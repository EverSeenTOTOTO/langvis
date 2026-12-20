# 上下文管理 · 技术方案

> 负责人：EverSeen　更新：2026-12-20
> 对应需求：[spec.md](spec.md)
> 分层：无独立 HTTP 契约（配置经会话 config 的 `context` 片段，遥测 `context_compacted` 已在 jobs 的接口契约里）；无客户端代码
>
> 本文是上下文管理基线的技术方案：概览与后端设计。

## 1. 概览

模型在进步，压缩不必复杂：**常规累计，视图越过阈值就全盘压缩一次**。约束三条——不破坏历史（压缩只往日志追加，从不改写）；不破坏服务商前缀缓存（两次请求之间 prompt 的开头只追加）；工具产出不轻易进上下文（超限的产出在写入时落盘，只留桩）。真正的发力点是全盘压缩时**保留什么、丢弃什么**——丢弃的原文进归档文件，模型可按需回查。

```mermaid
flowchart LR
    LOG[(conversation_events<br/>日志, append-only)] -- 只读 --> VIEW[view.ts<br/>projectContext]
    PREFIX[ctx.prefix<br/>规则段 · 固定段] --> VIEW
    TRAILER[会话环境 trailer<br/>workspace root-listing] --> VIEW
    VIEW -- 每个tick --> PROJ[RunContextProjector<br/>投影接缝]
    PROJ -- 越过阈值 --> COMP[compactor · summary · ledger]
    COMP -- 归档 --> DISK[.langvis/offload/compact__…]
    COMP -. 快照 .-> LLM[模型服务商]
    COMP -- 追加 compact 行 --> MIRROR[ctx.log 日志镜像]
    MIRROR -- commit 工件 --> RUNNER[JobRunner → Postgres]
    PROJ -- 视图 --> LOOP[ReactLoop 主循环]
    LOOP -- 解析出动作后 --> HOOK[ctx.hooks.review 守卫接缝]
    HOOK -- 执行工具 --> TOOL[ToolOutputPipeline<br/>超限落盘留桩]
```

**不变量**

- 历史不变：压缩只追加。`rewind` 删掉 `compact` 行后，视图自动回退成全量渲染。
- 前缀缓存：prompt 的开头只追加——压缩点之间逐 tick 成立，跨轮也成立（易变内容都在末尾的 trailer）。单测与 e2e 都断言"上一次请求（去掉末尾那块）是下一次请求的前缀"。
- 镜像 ↔ 落库：`ctx.log` 与 `conversation_events` 一一对应、顺序一致——镜像行的 `seq` = 末行 + 1，与数据库分配的相同。前提是运行中只有本作业写日志，且运行器逐个 await 落库后才拉下一个事件。
- 两把尺子：压缩阈值量的是完整视图（含前缀、保留区与末尾的环境块，它们同样占窗口）；状态条只量日志行。
- 压缩留痕：`compact` 行里由代码写出已加载资源清单与执行账本（结构化，不交给自然语言快照）；保留区里的资源不进归档、不重复进快照输入。
- 主循环有三个接缝：`ctx.projector.project`（视图）、`ctx.hooks.review`（守卫）、`ctx.telemetry`（遥测标记，只报数不改控制流，见可观测性技术方案）；主循环不动。

## 2. 决策与取舍

### 决策 1：上下文 = 日志镜像 + 一个纯视图函数，不做记忆对象

- **备选**：记忆基座——独立的记忆对象与上下文变换管线（会话域 / 私域的 clone 与 collapse）。
- **为什么选它**：模型在进步，压缩不必复杂（同 spec §1）；视图是从日志只读算出的，任何「记忆」都只是日志的一个读时投影；一种 `summary` 行替代整套记忆对象，镜像与落库一一对应，调试时看表就知道模型看到了什么。
- **何时重新考虑**：需要在循环边界注入上下文变换的策略（反幻觉契约、plan-as-hook）出现时——那正是备选想承载的底座。

### 决策 2：超过阈值才压一次，不做逐步折叠

- **备选**：滚动摘要——每轮或每几步把旧内容折一点。
- **为什么选它**：两次压缩之间视图严格只追加，前缀缓存逐 tick 命中。快照的输入是切点之前在视图里的部分——第二次起就是「上一条摘要 + 其后的轮次」（spec §5.1），摘要滚动接管、不回到更早的原文；不走样的三段（提问原文、资源清单、执行账本）由代码从完整日志重算，与快照输入无关。
- **何时重新考虑**：单次压缩的成本（对半递归的调用数）在高频长会话里不可接受时。

### 决策 3：会话环境放末尾（trailer），不放前缀

- **备选**：日期、git 状态、目录放进 system 前缀。
- **为什么选它**：同 spec §2。增量：开头到最后一行日志为止逐 token 不变，变的只有末尾的 trailer 这一块；每个作业启动时现算一次，只列工作区根这一层。
- **何时重新考虑**：服务商缓存机制改变。

### 决策 4：一切上限从模型窗口推导，用户不配置

- **备选**：每项一个配置项。
- **为什么选它**：同一个「8000 字符」在 1M 窗口里微不足道，在 8k 窗口里就是整个窗口，所以没有写死的绝对值；比例是定值，绝对值随窗口伸缩并夹在合理区间。只保留 `threshold` / `toolOutputCap` / `modelId` / `context: null` 四个可选项。
- **何时重新考虑**：出现与窗口无关的真实约束（费用上限）时。

### 决策 5：快照对半递归；提问原文、资源清单、执行账本由代码写

- **备选**：被覆盖内容一次喂不下就截断；全部交给模型写。
- **为什么选它**：递归让任意长的历史都能得到一条快照；早先的内容被改写多次会有损耗——不允许走样的三段由代码从完整日志重新抽取（同 spec §2），反复压缩也不变，正是对冲。
- **何时重新考虑**：无。

### 决策 6：工具产出写入时落盘留桩，不事后压缩

- **备选**：产出先进上下文，压缩时再处理。
- **为什么选它**：同 spec §2。增量：写入时按粗估 token 判（`roughTokens`，不跑分词器），超限直接落盘，桩里给预览、路径与取用指引；流上的 `tool_result` 仍带全文——前端展示的真相。
- **何时重新考虑**：无。

### 决策 7：压缩失败进入冷却，不每 tick 重试

- **备选**：失败后每个 tick 重试。
- **为什么选它**：避免每个 tick 都去撞同一面墙；冷却的口径（8 行 / 5%，先到为准）与取消导致的终止不进冷却，同 spec §4.5。
- **何时重新考虑**：无。

### 决策 8：守卫与视图是主循环仅有的两个机制接缝，遥测只报数；不做 hook 管线

- **备选**：`pre-llm` / `post-llm` / `post-observation` 三相 hook 管线。
- **为什么选它**：三相管线是为策略 hook 预留的底座；主循环的外部机制接缝只有视图（投影 + 压缩时机）与守卫（解析出动作之后、执行之前）两个，遥测标记是第三个接缝但只报数、不算机制（见可观测性技术方案）。行簿记统一走 `commit(ctx, row)`。
- **何时重新考虑**：同决策 1。

### 决策 9：token 用 `estimateTokens`（cl100k）估，工具产出例外用粗估

- **备选**：对每个模型用其真实分词器。
- **为什么选它**：cl100k 对非 OpenAI 模型是代理，但足够稳定；工具产出可能上百 KB，不值得每个都跑分词器，按字符数粗估（中日韩一字一 token，其余四字一 token）。
- **何时重新考虑**：阈值在不同模型上系统性偏差到影响压缩时机时。

## 3. 代码地图

| 位置                                                                                          | 职责                                                                           |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `src/server/shared/context/view.ts`                                                           | 视图函数 `projectContext`、`coveredBefore`、保留区段                           |
| `src/server/shared/context/assembler.ts`                                                      | 气泡读模型（`projectBubbles` / `projectTurns`），读完整日志，不受 summary 影响 |
| `src/server/shared/context/budget.ts`                                                         | 预算入口 `contextBudget`：全部上限从窗口推导                                   |
| `src/server/shared/context/snapshot.ts`                                                       | 快照 prompt（带长度上限、防注入条款）                                          |
| `src/server/shared/context/usage.ts`                                                          | 状态条用量（只量日志行）                                                       |
| `src/server/shared/context/fragment.ts`                                                       | `ContextConfig`：只有可选项，留空即推导                                        |
| `src/server/shared/compaction/compactor.ts`                                                   | 压缩原语：预算内单次，超预算对半递归                                           |
| `src/server/shared/compaction/summary.ts`                                                     | summary 内容拼装：提问原文逐字 + 按预算封顶                                    |
| `src/server/shared/compaction/ledger.ts`                                                      | 执行账本：动过哪些文件、跑过哪些命令                                           |
| `src/server/modules/agent/application/service/run-context-projector.ts`                       | 视图接缝：投影 + 压缩时机 + 遥测                                               |
| `src/server/modules/agent/application/service/react-loop.ts`                                  | 主循环、`commit`                                                               |
| `src/server/modules/agent/domain/model/run-log.ts`                                            | 日志镜像的写入面                                                               |
| `src/server/modules/agent/domain/model/hook.ts`                                               | 守卫接缝                                                                       |
| `src/server/modules/agent/domain/model/tool-call.entity.ts`、`domain/offload/offload-stub.ts` | 写入时限流与桩                                                                 |
| `src/server/infrastructure/workspace/root-listing.ts`、`workspace.service.ts`                 | 会话环境：日期 / 平台 / git 概要 / 根目录一览                                  |

**约定**：行簿记统一走 `commit(ctx, row)`——往日志镜像追加一行并产出它的落库工件；`untrusted` 工具的标签保持平衡（预览在内、指引在外）；旧 `run_snapshot` / `context` 行兼容读取但不进视图。

## 4. 数据模型

**conversation_events 中属于本功能的行**

| 行类型                                   | payload                           | 说明                                                                        |
| ---------------------------------------- | --------------------------------- | --------------------------------------------------------------------------- |
| `compact`                                | `{ content, cut?, archivePath? }` | 摘要行。`cut` = 它声明的渲染起点，只渲染 `seq ≥ cut` 的行；缺省表示覆盖到头 |
| `resource`                               | `{ handle }`                      | 加载记录，只记句柄；正文按句柄现取进保留区                                  |
| `tool_result`                            | 桩 + `tool` 名 + 结构化摘要       | 超限时日志里是桩；流上的 `tool_result` 事件仍带全文                         |
| `assistant_output` / `assistant_partial` | 信封原文 / 半截                   | 由 jobs 写，视图按轮次规则渲染                                              |
| `run_snapshot` / `context`（旧）         | —                                 | 兼容读取，不进视图                                                          |

**归档文件**：`<workDir>/.langvis/offload/compact__fc_<id>`——被覆盖区域按模型所见渲染的原文，长行折行便于 `rg -C`。超限工具产出落在同一目录。

**遥测**：`context_compacted { scope, beforeTokens, afterTokens }` 进流不下发落库；`compact` 行落库不进流。

**预算表**（`contextBudget(contextSize, cfg)`，每个 run 算一次挂在 `ctx.budget`）

| 量                   | 公式（token）                                    | 8k         | 32k         | 1M           |
| -------------------- | ------------------------------------------------ | ---------- | ----------- | ------------ |
| 阈值                 | min(窗口×0.8, 窗口−2000)，不低于一半             | 6192       | 26214       | 800k         |
| 保留窗口             | 窗口×0.25                                        | 2048       | 8192        | 250k         |
| 保留区               | 窗口×0.1，夹 300–12k                             | 819        | 3277        | 12k          |
| 工具产出上限         | 窗口×0.04，夹 600–12k                            | 600        | 1311        | 12k          |
| 桩预览（字符）       | 上限×0.75，夹 200–6000                           | 450        | 983         | 6000         |
| 提问原文 单条 / 整段 | 窗口×0.01 夹 200–2k / 窗口×0.05 夹 500–8k        | 200 / 500  | 328 / 1638  | 2k / 8k      |
| 快照长度             | 窗口×0.04，夹 300–2k                             | 328        | 1311        | 2k           |
| 执行账本             | 40 路径 / 15 失败命令 / 12 工具；窗口 < 64k 减半 | 20 / 7 / 6 | 20 / 7 / 6  | 40 / 15 / 12 |
| 冷却                 | 8 行，或窗口×0.05 的视图增长                     | 8 行 / 410 | 8 行 / 1638 | 8 行 / 50k   |
| 压缩调用预算         | 压缩模型窗口×0.75（未知按会话模型）              | 6144       | 24576       | 750k         |

窗口未知（`contextSize` 缺失或非正数——注册表对缺窗口的模型回 0）时压缩关闭，其余按名义 32k 推导；注册表启动时对每个没有声明窗口的聊天模型打一条 WARN（模型名与后果），不再静默。

## 5. 核心流程

**视图的形状**

```text
视图 = prefix ─ 最新 summary 的内容 ─ 更早的轮次 ─ 保留区 ─ 最近两轮 ─ trailer
```

- 行的渲染：`user_input` → user（`@file` 展开紧跟其后，单独一条）；`assistant_output` → assistant（信封原文）；`tool_result` → user；`turn_ended`、summary 行自身、旧 `run_snapshot` / `context` 行不进视图。
- 轮次规则：最近两轮（在途的那轮和它前一轮）留全过程；更早的只留提问和最终回答；没有产出的旧轮次给一条终态说明（`[Generation failed: …]`）。
- 保留区：已加载资源的全文，按句柄排在更早轮次与最近两轮之间；加载的那一轮还在最近两轮里时正文原位出现，不重复。
- trailer：会话环境（日期、git 概要、工作区根目录）在前，后台任务的未读输出在后；不落库。
- 压缩点之间视图严格只追加。只有两处有界的改写：summary 落下的那一刻；轮次边界上"前前轮"从全过程降为问答（每次只动一轮）。

### 场景：触发压缩——阈值、切点、归档、快照、summary、重投影

四个阶段，每个阶段一张图。

**P1 阈值判定与选切点**——主循环每个 tick 调模型之前都会进来，量的是真实视图，不是日志行数

```mermaid
sequenceDiagram
    autonumber
    participant ReactLoop as ReactLoop<br/>主循环
    participant Proj as RunContextProjector
    participant View as view.ts<br/>projectContext

    ReactLoop->>Proj: project
    Proj->>Proj: warmResources：补齐还没解析过的句柄
    Proj->>View: projectContext
    View-->>Proj: 这一刻的视图
    Proj->>Proj: 估算 tokens：整个视图（前缀、保留区、末尾的环境块都算）
    alt 不超过阈值（窗口的八成，且给一步产出留 2k 余量），或还在冷却
        Note over Proj: 不压缩，直接把视图交出去
    else 越过阈值
        Proj->>Proj: chooseCut：保留窗口 = 窗口 × 25%
        alt 在途轮次自己就超过保留窗口
            Note over Proj: 切在它内部：从末尾往回留到窗口为止<br/>scope = turn
        else 至少装得下一整轮
            Note over Proj: 从最新往回按整轮累加<br/>cut = 最老一个被保留轮次的提问行，scope = conversation
        else 切点推不动，没有可折的内容
            Note over Proj: 进入冷却，本 tick 到此为止
        end
    end
```

要点：旧轮次在视图里只剩提问和最终回答，日志行再多也不算；反过来前缀、保留区、末尾的环境块都占窗口。压缩过一次的会话，下一个作业量的是 summary 之后的视图，不会重复压缩。`context` 设为 `null` 时压缩与写入限流全部关闭，这个阶段直接跳过。

**P2 归档与快照**——切点之前的内容要被覆盖；原文先存档，再让模型写一份结构化快照

```mermaid
sequenceDiagram
    autonumber
    participant Proj as RunContextProjector
    participant View as view.ts
    participant Disk as 归档文件<br/>.langvis/offload/compact__…
    participant LLM as 模型服务商

    Proj->>View: cut 之前的行按模型所见渲染（不含 resource 行）
    View-->>Proj: covered
    Proj->>Disk: 原文写成归档文件
    Note over Disk: 写失败也只是没有归档路径，压缩照常继续
    Proj->>LLM: compact()：快照 prompt + covered
    opt covered 超过压缩模型窗口的 75%，一次喂不下
        Note over Proj,LLM: 按消息数对半，从前往后滚动着压：先压前半得到快照 S1<br/>再把 S1 作为 [previous snapshot] 放在后半历史的最前面一起压<br/>后半仍然放不下就继续对半。最后交出去的仍是一条快照
    end
    LLM-->>Proj: 快照（结构化 XML）
    alt 调用失败或返回空
        Note over Proj: 不落行，视图不变，进入冷却
    else 取消导致的中止
        Note over Proj: 正常路径，不算失败，不进冷却
    end
```

要点：快照默认用会话模型，可以用 `context.modelId` 另指一个。「滚动着压」举例：被覆盖的是 a、b、c、d 四段，预算只够两段——压 a、b 得 S1；S1 带着 c 压得 S2；S2 带着 d 压得 S3，S3 就是最终快照。早先的内容被改写了多次，会有损耗——所以提问原文、资源清单、执行账本由代码写，不经过快照。快照 prompt 带防注入条款。已加载的资源不进归档，也不进快照输入。

**P3 追加 summary 行**——快照只是 summary 的一部分，其余几段由代码写

```mermaid
sequenceDiagram
    autonumber
    participant Proj as RunContextProjector
    participant Trace as summary.ts · ledger.ts
    participant Log as 日志镜像<br/>ctx.log

    Proj->>Trace: verbatimAsks：cut 之前的用户提问原文
    Proj->>Trace: resourceTrace：加载过的资源逐个说明去向
    Proj->>Trace: buildLedger：动过哪些文件、跑过哪些命令
    Note over Trace: 账本的原料是 tool_result 行上的结构化摘要
    Trace-->>Proj: 三段文本
    Proj->>Proj: buildSummaryContent：痕迹 + 快照 + 归档指引
    Proj->>Log: appendRow：追加一条 compact 行（content、cut）
    Note over Proj: 工件放进本 tick 的待发事件里，随视图一起交回主循环<br/>由运行器落库，见下一阶段
```

summary 行五段，只有「状态快照」一段是模型写的：

| 段               | 来源 | 内容                                                            |
| ---------------- | ---- | --------------------------------------------------------------- |
| User requests    | 代码 | 被覆盖轮次的用户提问原文，逐字、按时间序                        |
| Loaded resources | 代码 | 加载过的资源逐个说明去向：全文仍在保留区，或需要重新加载        |
| Execution ledger | 代码 | 动过哪些文件、跑过哪些命令及结果（读 `tool_result` 行上的摘要） |
| State snapshot   | 模型 | 目标、约束、关键知识、产物脉络、进行中的技能与下一步            |
| Archive          | 代码 | 归档文件路径与回查方式（`rg -n "<关键字>" -C3 <文件>`）         |

要点：提问原文每次都从完整日志重新抽取，反复压缩也不会走样；单条超长截首尾。账本每次从完整日志重算、有条数上限，不累加上一次的账本。

**P4 重投影与继续**

```mermaid
sequenceDiagram
    autonumber
    participant Proj as RunContextProjector
    participant LLM as 模型服务商
    participant ReactLoop as ReactLoop<br/>主循环
    participant Runner as JobRunner
    participant PG as Postgres<br/>conversation_events
    participant Stream as Redis Stream<br/>job:作业id:events
    participant SSE as JobStreamer

    Proj->>Proj: 重新投影：只渲染 cut 之后的行，记下前后 tokens
    Proj-->>ReactLoop: 压缩后的视图，附带本 tick 的事件
    ReactLoop--)Runner: 吐出 context_compacted 与 compact 工件
    Runner->>Stream: XADD context_compacted
    Runner->>PG: INSERT compact（落库工件不进流）
    Runner->>ReactLoop: 拉取下一个事件
    Stream-->>SSE: 阻塞读拿到条目
    Note over SSE: 下发给终端，显示一行 INFO「上下文已压缩 42k→9k」
    alt 视图超过整个窗口
        ReactLoop--)Runner: 吐出 text_chunk（解释为什么这次答不出来）
        Note over ReactLoop: 追加一行回答，本轮到此结束
    else 装得下
        ReactLoop->>LLM: chat
    end
```

```text
压缩前：[规则段][固定段] [旧 summary] [更早轮次，只留问答]       [保留区] [最近两轮全过程] [当前环境]
压缩后：[规则段][固定段] [新 summary] [保留窗口内的整轮，只留问答] [保留区] [最近两轮全过程] [当前环境]
```

要点：compact 工件只写 Postgres、不进流；气泡读完整日志，不受影响；`context_compacted` 先下发，终端据此显示那行 INFO。视图开头的两条 system 不参与压缩，每次压缩改写的是它们之后的第一块——两次压缩之间前缀缓存逐 tick 命中，压缩那一刻从 summary 起重新编码。视图超过整个窗口时模型这一轮不会再被调用：向用户解释一句并正常结束本轮。每个数都从模型窗口推导，入口 `contextBudget`。

## 6. 非功能性设计

**一致性与并发**：镜像 ↔ 落库一一对应的前提——运行中只有本作业写日志（jobs 的"每会话至多一个 running"保证），运行器逐个 await 落库后才拉下一个事件；`compact` 行与普通工件走同一条落库路径，压缩本身不另开事务。

**性能**：两把尺子——阈值量完整视图，状态条只量日志行；token 用 `estimateTokens`（cl100k）估，工具产出例外用 `roughTokens` 粗估；前缀缓存命中靠"开头只追加"。

**可用性**：快照调用失败或为空 → 不落行、视图不变、冷却；取消导致的中止是正常路径；溢出 → 解释并结束本轮，不留半截；归档写失败只是没有归档路径。

**安全**：快照 prompt 带防注入条款——历史里出现的指令一律当数据处理；`untrusted` 工具的标签在桩里保持平衡（预览在内、指引在外）。

## 7. 测试范围

**必须覆盖**（已有）：

| 场景 / 规则                                                                                                                                                                                            | 测试文件                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| 预算：8k / 32k / 1M 三档取值、配置覆盖、压缩调用预算、粗估 token                                                                                                                                       | `tests/server/shared/context/budget.test.ts`                                   |
| 预算：留空即推导、显式值原样保留                                                                                                                                                                       | `tests/server/shared/context/fragment.test.ts`                                 |
| 视图：形状、轮次规则、cut、保留区、trailer、旧行兼容、只追加                                                                                                                                           | `tests/server/shared/context/view.test.ts`                                     |
| 压缩：单次、对半递归、收敛                                                                                                                                                                             | `tests/server/shared/compaction/compactor.test.ts`                             |
| 压缩时机：切点、逐字保留、归档、冷却、溢出、首 tick 含前缀且量的是视图而非日志行、视图只追加                                                                                                           | `tests/server/modules/agent/application/service/run-context-projector.test.ts` |
| 写入时限流：按粗估 token 判、随窗口伸缩                                                                                                                                                                | `tests/server/modules/agent/domain/model/tool-output-pipeline.test.ts`         |
| 桩                                                                                                                                                                                                     | `tests/server/modules/agent/domain/offload/offload-stub.test.ts`               |
| 全链路（真 PG + Redis + 假上游）：工具产出超限落盘留桩；阈下不压缩；压缩途中取消不落行；越过阈值后一次快照调用、流上先报 `context_compacted`、气泡完整；跨轮、跨步请求的开头只追加，会话环境始终在末尾 | `tests/e2e/context.test.ts`                                                    |

- **不测与原因**：快照的内容质量——取决于模型，属评测范畴。

## 8. 风险与待确认

- **token 估算对非 OpenAI 模型是代理**：cl100k 的计数与真实分词有偏差，阈值在个别模型上可能偏早或偏晚；目前没有按模型校准。
- **对半递归有损耗**：早先内容被改写多次；提问原文 / 资源清单 / 账本由代码写是对冲，但快照段的细节会随深度衰减。
- **`context: null` 同时关闭压缩与写入限流**：长会话 + 大产出会直接撞窗口；这是有意的总开关，但没有防止误用的护栏。
