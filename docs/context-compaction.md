# 上下文:一个视图函数、一种 summary 行、两个接缝

模型在进步,压缩不必复杂:**常规累计,视图越过阈值就全盘压缩一次**。约束有三条——

- **不破坏历史**:用户看到的气泡永远读完整日志;压缩只往日志追加,从不改写。
- **不破坏服务商前缀缓存**:两次请求之间,prompt 的开头**只追加**。
- **工具产出不轻易进上下文**:超限的产出在写入时就落盘,只留一小段桩。

真正的发力点是全盘压缩时**保留什么、丢弃什么**——丢弃的原文进归档文件,模型可按需回查。

## 词汇表

| 术语              | 含义                                                                        | 在代码/数据里                                                                  |
| ----------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| 日志              | 会话的全部事实,只追加,唯一事实源;气泡从这里出                               | `conversation_events` 表                                                       |
| 行                | 日志里的一条记录                                                            | `ConversationEvent`(`user_input`/`assistant_output`/`tool_result`/`compact`/…) |
| 轮次              | 用户提一次问 → 生成一个回答;提问行是它的锚                                  | 一条 `user_input` 到其 `turn_ended`                                            |
| 步 / tick         | ReAct 循环的一次迭代:调一次模型 →(可能)执行工具 → 追加行                    | `runReactLoop` 的一次循环                                                      |
| 在途              | 轮次已开始(提问已入日志)但还没到终态                                        | 有 `user_input`、尚无对应的 `turn_ended`                                       |
| 视图              | 模型这一刻看到的消息列表;由日志**只读**算出                                 | `projectContext(events, { prefix, trailer })`                                  |
| 前缀              | 视图开头永不折叠的常驻部分                                                  | `ctx.prefix`(只有 system prompt;子 agent 为 system + 任务)                     |
| 日志镜像          | 引擎内存里的事件数组:启动时读出的历史 + 运行中追加的行                      | `ctx.log`,与落库行一一对应                                                     |
| summary 行 / 压缩 | 往日志**追加**一条 `compact` 行;它的 `cut` 表示"我之前的行都被我覆盖"       | `compact { content, cut?, archivePath? }`                                      |
| cut               | 最新 summary 行声明的渲染起点:只渲染 `seq ≥ cut` 的行                       | `CompactPayload.cut`                                                           |
| 快照              | 压缩时让模型写的结构化摘要(七字段)                                          | `SNAPSHOT_PROMPT` 的输出,是 summary 内容的一部分                               |
| 保留窗口          | 压缩时尽量逐字留下的近期范围                                                | `budget.keepTokens`(窗口的 25%)                                                |
| 预算              | 各项上限的总入口,全部从模型窗口推导,用户不配                                | `contextBudget`(`shared/context/budget.ts`),每个 run 算一次挂在 `ctx.budget`   |
| 归档              | 被覆盖区域的原文写成的文件,供模型 `rg` 回查                                 | `<workDir>/.langvis/offload/compact__fc_<id>`                                  |
| 阈值              | 视图 tokens 超过它就压缩:窗口的八成,且给一步产出留 2k 余量                  | `budget.thresholdTokens`;`context.threshold` 给了比例就直接乘                  |
| 桩                | 工具结果超限时上下文里留下的那一小段(预览 + 路径 + 指引)                    | `cappedObservation`,预览长度 `budget.stubPreviewChars`                         |
| 保留区            | 视图里固定展示已加载资源全文的一段:按句柄、有预算、不因轮次变老或压缩而丢失 | `projectContext` 的保留区段                                                    |
| 加载记录          | 模型调 `load` 取回一份资源后落在日志里的那行,只记句柄                       | `resource { handle }`                                                          |
| 接缝              | 主循环留给外部机制的调用点;只有视图与守卫两个                               | `ctx.projector.project`、`ctx.hooks.review`                                    |

"历史"与"上下文"不是一回事:**历史 = 日志里的全部事实(用户可见),上下文 = 视图。压缩只动后者。**
轮内、轮间不区分:在途轮次就是"最近一轮",同一个视图函数、同一种 summary 行。

## 规则 1:视图是一个纯函数

```
视图 = prefix ─ 最新 summary 的内容 ─ 更早的轮次 ─ 保留区 ─ 最近两轮 ─ trailer
```

- **行的渲染**:`user_input` → user(`@file` 展开紧跟其后,单独一条);`assistant_output` → assistant(信封原文);
  `tool_result` → user;`turn_ended`、summary 行自身、旧的 `run_snapshot` / `context` 行不进视图。
- **轮次规则**:最近两轮(在途的那轮和它前一轮)留全过程;更早的只留提问和最终回答;
  没有产出的旧轮次给一条终态说明(`[Generation failed: …]`)。
- **保留区**:已加载资源(`load` 取回的工具参数与技能正文)的全文,按句柄排在更早轮次与最近两轮之间;
  加载的那一轮还在最近两轮里时正文原位出现,不重复。细则见 [tools-and-skills.md](tools-and-skills.md)。
- **trailer**:垫在全部行之后的不落库内容——会话环境(日期、git 概要、工作区根目录)在前,后台任务的未读输出在后。

压缩点之间视图严格只追加。只有两处有界的改写:summary 落下的那一刻;轮次边界上"前前轮"从全过程降为问答
(每次只动一轮)。

**会话环境为什么在末尾**:日期、git 状态、根目录每轮都可能变。放进前缀,前缀一变,服务商对整段历史的缓存就作废;
放在末尾,开头到最后一行日志为止逐 token 不变,变的只有最后一块。它每个作业启动时现算一次(作业内稳定),不落日志,
只列工作区根这一层——再往下由模型按需 `ls` / `rg`。

气泡是另一个读模型(`projectBubbles` / `projectTurns`),读完整日志,不受 summary 行影响。

## 规则 2:压缩 = 追加一条 summary 行

**每次调模型之前**检查:`tokens(视图,含前缀) > contextSize × threshold` → 压缩一次:

1. **选切点**:保留窗口 = 窗口的 25%。从最新往回按**完整轮次**累加,装得下的都留,
   `cut` = 最老一个被保留轮次的提问行。在途轮次自己就超过窗口 → 切在它内部,从末尾往回留到窗口为止。
2. **归档**:被覆盖的视图部分原文写成文件(与写入时限流同一落盘通道;长行折行,便于 `rg -C`)。
3. **快照**:一次 LLM 调用(`snapshotPrompt`,七字段 XML,长度上限随窗口)。只有输入超过压缩模型窗口的 75% 才对半递归——
   前半的快照作为 `[previous snapshot]` 带进后半。
4. **追加 summary 行**:内容 = 被覆盖的**全部提问原文**(逐字,单条与整段都按预算截首尾) + 快照 + 归档指引。它是落库工件,随流不下发,
   遥测 `context_compacted { scope, beforeTokens, afterTokens }` 在流上可见。
5. **重新投影**:仍超窗(`tokens > contextSize`)→ overflow,向用户解释并停止。

LLM 报错或空结果:不落行、视图不变;冷却到日志再长 8 行、或视图再长窗口的 5%(先到为准)才重试。取消导致的终止是正常路径,不算失败。
`context: null` = 压缩与写入限流全部关闭。

## 规则 3:写入时限流

工具结果(序列化后)超过写入上限 → **全文落盘**,回灌给模型的只剩桩:头部预览 + 路径 + 取用指引(`rg -n "<keyword>" -C3 <file>` / `sed -n`,不要整读)。
上限随模型窗口推导:窗口的约 4%,夹在 600–12k token,按粗估 token 判(中日韩约一字一 token,其余约四字一 token——同一个
字符数在不同语言下差好几倍,不能按字符一刀切);`context.toolOutputCap` 给了字符上限时改按字符判。预览长度是上限对应的约四分之三字符,夹在 200–6000。
`untrusted` 工具的标签保持平衡(预览在内、指引在外)。
流上的 `tool_result` 事件仍带全文(前端展示的真相);日志里的 `tool_result` 行是桩,并带 `tool` 名与结构化摘要。

## 规则 4:主循环只有两个接缝

```ts
for (;;) {
  const view = await ctx.projector.project(ctx); // 视图 = 规则 1 + 规则 2;遥测随视图返回
  …调用 LLM、解析…
  if (ctx.hooks) yield* ctx.hooks.review(ctx);    // 守卫:解析出动作之后、执行之前
  …执行工具…
}
```

行簿记统一走 `commit(ctx, row)`:往日志镜像追加一行并产出它的落库工件。新机制只有这两个落点,主循环不动。

## 保留与丢弃

| 内容                                                         | 压缩后                     | 去向                          |
| ------------------------------------------------------------ | -------------------------- | ----------------------------- |
| 被覆盖轮次的用户提问原文                                     | **保留**(逐字;超长截首尾)  | summary 行                    |
| 保留窗口内的轮次(按整轮)                                     | **保留**(逐字)             | 日志行                        |
| 已加载的工具参数 / 技能正文(保留区内)                        | **保留**(有预算)           | `resource` 行 + 按句柄现取    |
| 未被覆盖的更早轮次                                           | 只留提问和最终回答         | 日志行                        |
| 被覆盖轮次的工具调用、工具结果、中间回答                     | 丢弃 → 执行账本 + 快照概括 | 归档文件(原文可回查)          |
| 超限的工具产出正文                                           | 从一开始就不进上下文       | `<workDir>/.langvis/offload/` |
| `turn_ended`、旧 summary、旧 `run_snapshot`、旧 `context` 行 | 不进视图                   | —                             |

## 契约

1. **历史不变**:压缩只追加。rewind 删掉 summary 行后,视图自动回退成全量渲染。
2. **前缀缓存**:prompt 的开头只追加——压缩点之间逐 tick 成立,跨轮也成立(易变内容都在末尾的 trailer 里)。
   单测与 e2e 都断言"上一次请求(去掉末尾那块)是下一次请求的前缀"。
3. **镜像 ↔ 落库**:`ctx.log` 与 `conversation_events` 一一对应、顺序一致——镜像行的 `seq` = 末行 + 1,
   与数据库分配的相同。前提是运行中只有本作业写日志,且运行器逐个 await 落库后才拉下一个事件。
4. **两把尺子**:压缩阈值量的是完整视图(含前缀、保留区与末尾的环境块,它们同样占窗口);状态条只量日志行,
   所以这部分越大,条到阈值时的读数越低。
5. **压缩留痕**:compact 行里由代码写出已加载资源清单与执行账本(结构化,不交给自然语言快照);
   保留区里的资源不进归档、不重复进快照输入。

## 预算

各项上限全部从模型窗口推导,用户不配置。入口是 `contextBudget(contextSize, cfg)`(`shared/context/budget.ts`),每个 run 算一次。比例是定值,绝对值随窗口伸缩并夹在合理区间——
同一个「8000 字符」在 1M 窗口里微不足道,在 8k 窗口里就是整个窗口,所以这里没有写死的绝对值。

| 量                   | 公式(token)                                     | 8k         | 32k         | 1M           |
| -------------------- | ----------------------------------------------- | ---------- | ----------- | ------------ |
| 阈值                 | min(窗口×0.8, 窗口−2000),不低于一半             | 6192       | 26214       | 800k         |
| 保留窗口             | 窗口×0.25                                       | 2048       | 8192        | 250k         |
| 保留区               | 窗口×0.1,夹 300–12k                             | 819        | 3277        | 12k          |
| 工具产出上限         | 窗口×0.04,夹 600–12k                            | 600        | 1311        | 12k          |
| 桩预览(字符)         | 上限×0.75,夹 200–6000                           | 450        | 983         | 6000         |
| 提问原文 单条 / 整段 | 窗口×0.01 夹 200–2k / 窗口×0.05 夹 500–8k       | 200 / 500  | 328 / 1638  | 2k / 8k      |
| 快照长度             | 窗口×0.04,夹 300–2k,写进 prompt                 | 328        | 1311        | 2k           |
| 执行账本             | 40 路径 / 15 失败命令 / 12 工具;窗口 < 64k 减半 | 20 / 7 / 6 | 20 / 7 / 6  | 40 / 15 / 12 |
| 冷却                 | 8 行,或窗口×0.05 的视图增长                     | 8 行 / 410 | 8 行 / 1638 | 8 行 / 50k   |
| 压缩调用预算         | 压缩模型窗口×0.75(未知按会话模型)               | 6144       | 24576       | 750k         |

窗口未知时压缩关闭,其余按名义窗口 32k 推导。token 用 `estimateTokens`(cl100k)估,对非 OpenAI 模型是代理;
工具产出那一条例外,用 `roughTokens` 粗估——产出可能上百 KB,不值得每个都跑分词器。

## 配置

`ContextConfig`(`shared/context/fragment.ts`)只有可选项,全部留空即按窗口推导:

| 键              | 含义                                         |
| --------------- | -------------------------------------------- |
| `threshold`     | 压缩触发比例;给了就直接乘窗口,不再留 2k 余量 |
| `toolOutputCap` | 单条工具结果的上限(字符);给了就按字符判      |
| `modelId`       | 压缩模型,缺省用会话模型                      |
| `context: null` | 压缩与写入限流全部关闭                       |

## 代码地图

| 文件                                                                                      | 职责                                        |
| ----------------------------------------------------------------------------------------- | ------------------------------------------- |
| `server/shared/context/view.ts`                                                           | 视图函数、`coveredBefore`                   |
| `server/infrastructure/workspace/root-listing.ts`、`workspace.service.ts`                 | 会话环境:日期/平台/git 概要/根目录一览      |
| `server/shared/context/usage.ts`                                                          | 状态条用量                                  |
| `server/shared/context/budget.ts`                                                         | 预算入口:全部上限从窗口推导                 |
| `server/shared/context/snapshot.ts`                                                       | 快照 prompt(带长度上限)                     |
| `server/shared/compaction/compactor.ts`                                                   | 压缩原语(预算内单次,超预算对半递归)         |
| `server/shared/compaction/summary.ts`                                                     | summary 内容拼装(提问原文逐字 + 按预算封顶) |
| `server/modules/agent/application/service/run-context-projector.ts`                       | 视图接缝:投影 + 压缩时机 + 遥测             |
| `server/modules/agent/application/service/react-loop.ts`                                  | 主循环、`commit`                            |
| `server/modules/agent/domain/model/run-log.ts`                                            | 日志镜像的写入面                            |
| `server/modules/agent/domain/model/tool-call.entity.ts`、`domain/offload/offload-stub.ts` | 写入限时流                                  |
| `server/modules/agent/domain/model/hook.ts`                                               | 守卫接缝                                    |

CLI 端收到 `context_compacted` 后显示一行 INFO(`🗜 上下文已压缩 42k→9k`),历史区不受影响。

## 测试地图

- 预算:`tests/server/shared/context/budget.test.ts`(8k / 32k / 1M 三档的取值、配置覆盖、压缩调用预算、粗估 token);
  `tests/server/shared/context/fragment.test.ts`(留空即推导、显式值原样保留)。
- 视图:`tests/server/shared/context/view.test.ts`(形状、轮次规则、cut、保留区、trailer、旧行兼容、只追加)。
- 压缩:`tests/server/shared/compaction/compactor.test.ts`(单次、对半递归、收敛);
  `run-context-projector.test.ts`(切点、逐字保留、归档、冷却、溢出、首 tick 含前缀且量的是视图而非日志行、视图只追加)。
- 写入限时流:`tests/server/modules/agent/domain/model/tool-output-pipeline.test.ts`(按粗估 token 判、随窗口伸缩)、`domain/offload/offload-stub.test.ts`。
- 全链路(真 PG + Redis + 假上游):`tests/e2e/context.test.ts`——工具产出超限落盘留桩;
  阈下不压缩;压缩途中取消不落行;越过阈值后一次快照调用、流上先报 `context_compacted`、气泡完整;
  跨轮、跨步请求的开头只追加,会话环境始终在末尾。

时序图见 [sequences/compaction.md](sequences/compaction.md)。
