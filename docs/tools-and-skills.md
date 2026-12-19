# 工具与技能:固定段、资源句柄、保留区、输出管线

模型每一步能用到什么、加载过的东西怎么留住、产出怎么处理、子 agent 怎么问人——都由这一套机制决定。
设计约束:不破坏前缀缓存;压缩后加载过的东西要留痕;调度要简单;以编码任务为核心。

## 词汇表

| 术语            | 含义                                                                             | 在代码里                                         |
| --------------- | -------------------------------------------------------------------------------- | ------------------------------------------------ |
| 工具            | 有 id、读写属性、参数 schema、执行器的原子能力                                   | `Tool` + `ToolConfig`                            |
| 读工具 / 写工具 | 读 = 无副作用,可与同批其它读工具并发;写 = 改变状态,是栅栏                        | `ToolConfig.kind`                                |
| 控制工具        | 决定对话走向而非做事:回答、提问、加载、派生子任务。必须是一次响应里唯一的动作    | `CONTROL_FLOW_TOOLS`                             |
| 组              | 工具与技能的命名集合:`control` `core` `documents` `voice` `general` `internal`   | `ToolConfig.group`、技能 front matter 的 `group` |
| 预设            | 一份"组 → 呈现方式"的命名配置,会话选一个                                         | 会话配置 `tools.preset`                          |
| 呈现方式        | `inline`(完整内容进固定段)/ `listed`(目录里一行,按需加载)/ `off`(不可见、不可用) | `tool-presets.ts`                                |
| 规则段          | 视图第一条 system 消息:行为规则                                                  | `BASE_PROMPT` / `SUBAGENT_PROMPT`                |
| 固定段          | 视图第二条 system 消息:内联工具完整 schema、目录、内联技能正文、组说明           | `AgentService.prefix()`                          |
| 目录            | 固定段里一行一个的清单:列出的工具与技能,以及怎么加载                             | `formatToolRoster` / `formatSkillRoster`         |
| 资源 / 句柄     | 可加载的内容:工具的完整参数(`tool:<id>`)、技能正文(`skill:<id>`)                 | 句柄字符串                                       |
| 加载            | 模型调 `load` 取回一份资源;日志里只落一行句柄,不存正文                           | `resource { handle }` 行                         |
| 保留区          | 视图里固定展示"已加载资源全文"的一段:按句柄、有预算、不因轮次变老或压缩而丢失    | `projectContext` 的保留区段                      |
| 痕迹            | compact 行里由代码写出的部分:已加载资源清单、执行账本、用户提问原文              | `buildSummaryContent`                            |
| 执行账本        | 被覆盖区间内工具执行的结构化汇总:动过哪些文件、跑过哪些命令及结果                | `buildLedger`                                    |
| 摘要(digest)    | 工具执行结束时产出的小结构化结果,随 `tool_result` 行落库                         | `Tool.digest()`                                  |
| 管线            | 工具产出一律经过的有序处理段                                                     | `ToolOutputPipeline`                             |
| HITL 请求       | 需要人回应的请求(提问或审批)                                                     | `tool_progress { status: 'awaiting_input' }`     |

## 上下文构成

```
[规则段]     system:行为规则。进程内固定。
[固定段]     system:内联 schema + 目录 + 组说明。由预设决定,会话内不变。
[更早内容]   最新 compact 行(有则);其后是更早轮次,只留提问与最终回答。
[保留区]     已加载资源的全文,按句柄,有预算。
[最近两轮]   在途轮次与前一轮的全过程。只追加。
[当前环境]   日期/git/根目录/后台任务输出。每个作业现算。
```

缓存账:开头两段在会话内不变;压缩点之间后面的段只追加。加载的那一步,正文原位出现在视图末尾;
那一轮变老或被压缩覆盖时,正文迁入保留区——保留区排在最近两轮之前,而这一刻最近两轮本来就要重新编码。
有界改写共三处:压缩落下 summary、轮次边界前前轮降为问答、加载的正文迁入保留区(与前者同时发生)。
压缩规则见 [context-compaction.md](context-compaction.md)。

## 工具模型

```ts
interface ToolConfig {
  name: string;
  description: string;
  kind: 'read' | 'write';
  group: string;
  inputSchema?;
  outputSchema?;
  untrustedOutput?;
}
```

- `control` 组恒内联;`internal` 组不在任何预设里、也不能被 `load`(只供 `document_store` 内部调用)。
- 技能 front matter 可写 `group`(缺省 `general`),与工具同受预设约束:`document_archive` 依赖 documents 组的工具,同开同关。
- 预设:

| 预设           | control | core   | documents | voice  | general(技能) |
| -------------- | ------- | ------ | --------- | ------ | ------------- |
| `coding`(默认) | inline  | inline | listed    | listed | listed        |
| `documents`    | inline  | inline | inline    | listed | listed        |
| `all`          | inline  | inline | inline    | inline | inline        |
| `minimal`      | inline  | inline | off       | off    | off           |

- `AgentService.prefix(runtimeConfig, { exclude?, base? })` 返回 `[规则段, 固定段]`;两段各自按内容缓存
  (`WeakMap<Prompt>` 与 `${preset}:${exclude}` 键)。子 agent 传 `base: SUBAGENT_PROMPT`。

## 调度

- 模型可在一次响应里写多个 `<tool_call>`。连续的读工具并发执行,写工具是栅栏(等在飞的读批排干后独自执行)。
- 控制工具(`response_user`、`ask_user`、`load`、`call_subagents`)必须是一次响应里唯一的动作——所有子任务放进同一次调用。
- 工具 schema 准则:参数扁平、不超过 5 个、能不嵌套就不嵌套。

## 加载与记忆

- `load { skill?: <id>, tool?: <id> }`:回句柄与长度。句柄不存在 → `tool_error`,不落行;重复加载 → 回一句"已加载",不落新行。
- 加载记录 `resource { handle }` 是落库工件(与 `round` / `observation` / `compact` 同类):镜像行与落库行一一对应;
  **两处** `PERSISTED_EVENT_TYPES`(`agent-run-executor.ts`、`job-runner.ts`)与 JobRunner 的落库分支要一起改。
- 正文由 `RunContextProjector` 按句柄现取(`skill:<id>` → 去掉 front matter 的正文;`tool:<id>` → 完整参数文档),每个 run 只解析一次。
- 保留区预算 `max(2000, min(0.1 × contextSize, 12000))` token,从最新往回留,至少留住最新一份;被淘汰的句柄留一行重新加载提示。
- 子 agent 的保留区各自独立,不共享、不落库。

## 压缩痕迹

compact 行在提问原文之外,由代码写出两段(不交给自然语言快照):

```
## Loaded resources
- skill:mock_interviewer — <一句描述>(full text is kept below)
- skill:translate — <一句描述>(evicted — reload with `load skill=translate`)
## Execution ledger
- files (edit/create): README.md, src/a.ts ×2
- commands: 42 run, 3 failed — `pnpm test` (exit 1); `npm run build` (exit 2)
- web_fetch ×5; document_search ×1 (1 failed)
```

- 摘要的约定:`cmd` + `exitCode` 记为一次命令(非零退出也算失败),`path` + `op` 记为一次文件操作,其余工具按名字计数。
- 账本每次从完整日志重算、有界,不累加上一次的账本。快照 prompt 另有 `<active_workflows>` 字段。
- 已加载的资源不进归档(可重新加载),也不重复进快照输入。

## 工具收敛

- **控制**:`response_user { message, voice? }`(给出 `voice` 即合成语音)、`ask_user`、`load`、`call_subagents`。
- **核心**:`bash { command, timeout?, background? }`、`tasks { action: list|wait|kill, taskId?, tail? }`(后台任务控制面,
  从 bash 迁出)、`read_file { path, startLine?, endLine? }`(带行号,单次至多 2000 行)、`write_file { path, content }`、
  `edit_file`、`web_fetch`、`links_extract`。
- **documents**:`pdf_extract`、`document_store`、`document_search`、`document_metadata_extract`。
- **voice**:`text_to_speech`、`speech_to_text`。语音组可见时固定段只带一句指引:要语音回复就给 `response_user` 传 `voice: { voice, emotion }`,
  音色与情绪的取值靠 `load tool=text_to_speech` 展开——25 个音色 id 不常驻前缀。
- **internal**:`content_chunk`、`embedding_generate`。
- 授权:`read_file` 限定在工作区内,不需要授权;`write_file` / `edit_file` 走 `edit-path`(按路径记 grant)。

## 子 agent 与 HITL

- 子 agent 的工具集 = 父预设减 `call_subagents`(不嵌套);授权与父相同。
- 提问与审批**越级上报到人**:父 run 的 `call_subagents` 把子 run 的待答请求转成一条顶层
  `tool_progress { status: 'awaiting_input', callId: 父调用#子run, data: { message, schema, source } }`,
  消息里注明来自哪个子任务;父 agent 不介入。并行的子任务可以同时有多条待答。
- 回答路径与取消见 [human_in_the_loop.md](human_in_the_loop.md)。

## 输出管线

`ToolOutputPipeline`(每个 run 一个实例,`ToolCall` 委托它):

1. **observe**(structure + cap):产出转文本、untrusted 包装;超过写入上限(随模型窗口推导,`context.toolOutputCap` 可按字符覆盖)全文落盘、只留桩。
2. **digest**:结构化摘要;失败统一带 `failed: true`。
3. **report**:每次调用一个 `tool.call` span(并发批里的调用同样有)与时长指标。

内容审查、采集上报:新增一段并在 `report` 之前接入;目前没有预置空实现。

## 测试地图

- 预设与固定段:`tests/server/modules/agent/application/service/agent.service.test.ts`。
- 调度与信封:`react-loop.test.ts`(读并发/写栅栏、控制工具独占、加载记录落行、摘要落库)。
- 加载器:`tests/server/modules/agent/implementations/tools/Load/index.test.ts`;保留区:`view.test.ts`、
  `run-context-projector.test.ts`;账本:`tests/server/shared/compaction/ledger.test.ts`。
- 管线:`tests/server/modules/agent/domain/model/tool-output-pipeline.test.ts`。
- 上报路由:`CallSubagents/index.test.ts`、`agent-run-executor.launch.test.ts`、`job-control.test.ts`、
  `HumanInputController.test.ts`;CLI fork 的 `agent-protocol.test.ts`。
- 全链路(真 PG + Redis + 假上游):`tests/e2e/context.test.ts`。

时序图见 [sequences/tool-execution.md](sequences/tool-execution.md)(解析与守卫、执行、产出限流、回灌、批调度)
与 [sequences/human-input.md](sequences/human-input.md)(授权门、提交、作答之后、子 agent 越级上报)。
