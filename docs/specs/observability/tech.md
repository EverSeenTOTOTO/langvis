# 可观测性 · 技术方案

> 负责人：EverSeen　更新：2026-12-20
> 对应需求：[spec.md](spec.md)
> 分层：接口契约 → [tech.api.md](tech.api.md)（七个只读接口）· 前端方案 → [tech.frontend.md](tech.frontend.md)（终端 CLI 的本轮用量行；客户端不做仪表盘）
>
> 本文 = 概览 + 后端。基线写完整的设计；变更只写改动涉及的部分，且写改动后的完整内容，未变的章节整节删掉。不复述 spec，也不复述其他层文件 — 链接过去。
> 标「可选」的章节按条件删，没标的是基线必填；变更在此之上再删掉所有未涉及的章节。删掉章节后面的编号一律前移重排，不留空号——空号看起来像被人删了什么；文内与跨文档的 § 引用跟着改成新号。

## 1. 概览

本模块把「一次运行发生了什么」变成 langvis 自己库里的行：运行一行、每步一行、每次模型调用一行、每次工具调用一行、每次压缩一行；再加上每个作业相关请求一行的链路表。写的一侧有三类入口——循环里的计时标记（`ctx.telemetry`）、进程内信号（`llm.call` / `db.slowQuery` / `http.response` / `hitl.submitted`）、运行器的落库与推送计时；全部汇到 `RunRecorder`，在业务事务之外串行写库。全局开关（用户设置，默认开）关掉时，这三类入口对新的运行都变成空操作，追踪标识与日志照常。读的一侧是 `ObservabilityController` 的七个只读接口：记录、链路、日志条目（扫文件）、分组聚合（SQL）、健康快照（Redis 汇总的进程指标）。OpenTelemetry 管道整体拆除。

```mermaid
flowchart LR
    REQ[客户端请求] --> MW[RequestIdMiddleware<br/>traceId · TraceContext.run]
    MW --> H[JobController / HumanInputController<br/>TraceContext.update turnId · jobId]
    H --> PG[(PostgreSQL<br/>jobs.traceId)]
    PG --> SCH[JobScheduler 认领]
    SCH --> RUN[JobRunner.run<br/>TraceContext.run 作业的 traceId]
    RUN --> EXE[AgentRunExecutor.execute<br/>TraceContext.bindRun 分支]
    EXE --> LOOP[ReactLoop tick<br/>ctx.telemetry.mark]
    LOOP --> LLM[LlmProvider]
    LLM -.->|signals: llm.call| RR[RunRecorder]
    DBLOG[SlowQueryLogger] -.->|signals: db.slowQuery| RR
    EXE -- observe 事件 --> RR
    RUN -- persist / push 计时 --> RR
    RR -- 串行写链，业务事务外 --> T[(run_records · run_steps<br/>run_model_calls · run_tool_calls · run_compactions)]
    MW -.->|signals: http.response| RTR[RequestTraceRecorder]
    RTR --> RT[(request_traces)]
    SAMP[ProcessSampler] -- 10s --> REDIS[(Redis<br/>obs:instance:*)]
    API[ObservabilityController] --> Q[ObservabilityService]
    Q --> T
    Q --> RT
    Q --> REDIS
    Q --> LF[LogFileReader<br/>logs/*.log]
```

虚线是进程内信号（即发即忘，`signals` 总线上的事件名标在边上）；`RunRecorder` 的写链是异步边界——记录永远不进业务事务。事务边界只有两处：作业相关请求写 `jobs` 的那笔，和运行器逐工件 `eventRepo.append` 的那笔（见 jobs 的技术方案）。

**不变量**

- 记录写入永不进入业务事务、永不抛进循环：`RunRecorder` 的每个入口都吞错——失败只计 `recordsLost` 并经 `recordErr('record')` 记一条 error；作业的终态不依赖记录写成功。
- 终态先于作业终态：执行器在生成器 `finally` 里 await 刷写（上限 `flushTimeoutMs`），运行器才会走到 `finalizeTurn`——「在途可查、终态即完整」靠这一条。
- 环节之和等于步长：`projectMs + chatTtftMs + chatStreamMs + parseMs + guardMs + toolsMs + persistMs + pushMs + otherMs = totalMs`，`otherMs` 由 recorder 算，不留黑洞；`chatTtftMs + chatStreamMs` 是模型调用的墙钟。
- 追踪标识只有一个来源：请求来自 `RequestIdMiddleware`，后台工作开始时自生成；作业行、运行记录、模型调用、日志都从 `TraceContext` 取，谁都不自己造。
- 每个运行在自己的 `TraceContext` 分支里：子运行的 `bindRun` 复制父的 store 再改 `runId`，不改写父的——否则父在子运行之后的模型调用会算到子头上。
- 时长只进记录，不进日志；链路上每个失败节点有一条同 traceId、落在其时间窗内的日志——靠机制：现场经 `recordErr` 记，记录器按节点核对、缺了兜底（场景 F）；时长只进记录，失败日志不带耗时。
- 服务商回报优先，估算一定带 `usageSource = 'estimate'`；汇总永远两列分开。
- 子运行的 `rootJobId` 等于父的；父取消，子的记录也收尾为 `cancelled`。
- 删会话级联删记录（FK `ON DELETE CASCADE`）；回退删作业时按 `rootJobId` 删记录。
- 全局开关只关记录，不关追踪标识与日志；开关在运行开始时读一次，在途运行按开始时的状态跑完，不留半截记录。

**落点对照**——spec「留给技术设计的问题」每行的去处：

| spec §8 的问题                                               | 去向                                                                                                |
| ------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| 追踪标识与现有请求标识是一回事还是两个                       | 一个，代码里统一改名 `traceId`（决策 3）                                                            |
| 作业行怎么携带追踪上下文、另一实例怎么接上、流式期间怎么保持 | `jobs.traceId` 列 + `TraceContext.bindRun`（决策 4、场景 A）；ALS 作用域覆盖整个流式期              |
| 一轮里并发的几个请求怎么按轮次归拢                           | `request_traces.turnId`，按轮次查（§4 Q7）                                                          |
| 拆除 OpenTelemetry SDK 的范围                                | 决策 12 + §3 代码地图                                                                               |
| 链路与运行记录落在哪、在途可查与终态完整怎么同时满足         | 独立表（决策 2）；步结束即写、终态刷写（场景 D）                                                    |
| 环节耗时的计时点放在哪一层                                   | 场景 B 的标记表；服务商请求耗时在 `LlmProvider` 取                                                  |
| 服务商用量怎么取                                             | 决策 7                                                                                              |
| 已有但从未写入的用量列、从未累加的重试计数                   | `jobs.tokens` 删除；`retry_created` 随 `metrics.ts` 删除，透明重试次数进 `run_model_calls.attempts` |
| 后台拉起的运行没有请求标识                                   | 作业行带 `traceId`；无请求的后台工作 `TraceContext.run({ traceId: generateId('bg') })`              |
| 任务类别三属性从哪取                                         | 决策 8                                                                                              |
| 运行参数的记录范围、多实例下服务版本怎么读                   | `params` 五段 + `budget`；版本构建注入（决策 11），多实例各自记录自己的版本                         |
| 慢查询怎么捕获                                               | `SlowQueryLogger`（§3、场景 B 要点）                                                                |
| 「不漏」靠约定还是机制                                       | 靠机制：现场 `recordErr` + 记录器核对兜底（场景 F）                                                 |
| 读接口的形态、聚合在哪做、日志条目从哪取                     | [tech.api.md](tech.api.md)；聚合在 SQL；日志条目扫文件（决策 10）                                   |
| 指标的基数边界与采样                                         | 没有标签基数：指标全部由 SQL 聚合；进程 HTTP 计数按路由模板，有限集                                 |

## 2. 决策与取舍

### 决策 1：自建记录表承载链路，不留 OpenTelemetry SDK

- **备选**：保留 SDK、关掉导出，自写一个 `SpanExporter` 把 span 落到 Postgres。
- **为什么选它**：spec 的链路是固定七层（请求 → 作业 → 运行 → 步 → 环节 → 调用 → 服务商请求 / 数据库），节点就是记录表的行；需要的「基础设施级」信息只有慢查询与服务商请求，各有单点可取（TypeORM 日志器、`LlmProvider`）。SDK 的十四个包、span 剪枝、span 到行的映射都是净负担。
- **何时重新考虑**：需要任意基础设施调用的耗时（如每条 Redis 命令）时，加一张轻量 span 表，不是把 SDK 请回来。

### 决策 2：运行记录独立建表，不扩展对话事件日志

- **备选**：把计时、用量、参数塞进 `conversation_events` 的 payload。
- **为什么选它**：事件日志是模型看到的真相（投影读它），遥测是另一个读者；解析失败的原话和工具参数会让日志膨胀，投影还得过滤；聚合要在 SQL 上跑，jsonb payload 没有索引。
- **何时重新考虑**：无。

### 决策 3：追踪标识就是请求标识，代码里统一叫 `traceId`

- **备选**：保留 `requestId` 的名字，只在作业列上叫 `traceId`。
- **为什么选它**：两个名字一个值是新人陷阱。`TraceStore.requestId → traceId`、日志字段与控制台格式 `[rId:] → [tr:]`、`req.log` 的 child 元数据同名改；响应头 `X-Request-Id` 不动（CLI 兼容）。
- **何时重新考虑**：CLI 改造时可以顺手换 header 名。

### 决策 4：作业行携带 traceId，跨实例靠它接链；运行在自己的 store 分支里

- **备选**：Redis 存 trace → job 的映射。
- **为什么选它**：作业行本来就是跨实例的交接点（租约），一列就够，不引入第二个真相源。`AgentRunExecutor.execute` 不再 `TraceContext.update({ runId })`——那会改写与父共享的 store——改为 `TraceContext.bindRun(runId)`：复制当前 store、改 `runId`，每次 `next()` 重新进入这个分支（ALS 不跨 yield，这是 `traceGen` 早就在做的事）。
- **何时重新考虑**：无。

### 决策 5：主循环加计时标记，作为第三个接缝

- **备选**：只在循环外观测——模型调用、工具、落库、推送都能在循环外精确拿到，投影 / 解析 / 守卫并进「其他」。
- **为什么选它**：spec 要求每个环节可见且之和等于步长。标记是七处 `ctx.telemetry.mark()`，`AgentRunContext.telemetry` 默认 no-op 实现，不改任何控制流。react-loop 基线的不变量「只有视图与守卫两个接缝」随之改为三个（已对账）。
- **何时重新考虑**：标记开始承载逻辑时。

### 决策 6：落库与推送的时长由运行器计量，从循环的墙钟里扣回

- **备选**：循环在 yield 前后自己量。
- **为什么选它**：运行器是唯一的落库与分流点（拉模型），它量最准。循环只记段边界的墙钟；recorder 把与之重叠的 `persist` / `push` 扣出来，余数进 `otherMs`。
- **何时重新考虑**：无。

### 决策 7：服务商用量——`stream_options.include_usage` + 注册表开关 + 首次 400 自动回退

- **备选**：统一本地估算。
- **为什么选它**：对账与缓存命中只有服务商知道。本地 vLLM / SGLang 兼容该参数；不兼容的模型在 `config/providers.json` 上标 `streamUsage: false`；没标又报 400 且错误提到 `stream_options` 的，进程内记住、立刻去掉该参数重发一次，并写 warn 提示去注册表关掉。估算同时记，偏差用来校准预算闸的估算器。
- **何时重新考虑**：服务商给出更细的用量字段（如缓存写入）时扩列。

### 决策 8：任务类别三属性——会话来源是新增列，预设与目录类型在运行开始时快照

- **备选**：事后让模型给会话分类。
- **为什么选它**：客观、可过滤、不花钱。`conversations.source` 由创建方决定（CLI 传工作目录 → `cli`，网页端不传 → `web`，邮件归档 → `email`）；目录类型按路径约定判一次写进记录（归档目录根下 → `archive`，系统临时目录下 → `temp`，目录含 `.git` → `repo`，其余 → `other`），之后路径变了不影响历史。
- **何时重新考虑**：需要比「来源 × 预设 × 目录」更细的任务类型时，在记录上加一个模型标注列，不改这三列。

### 决策 9：指标从记录算，进程指标只有当下值并经 Redis 汇总

- **备选**：自建时序表。
- **为什么选它**：单用户量级，percentile 查询在几千行上是毫秒级；时序存储是 OpenObserve 的活，拆了就不补。多实例快照靠每 10 秒写一次 Redis 键，30 秒 TTL。
- **何时重新考虑**：记录到百万行，或需要进程指标的趋势。

### 决策 10：日志文件全环境 JSON，按追踪标识扫文件取条目

- **备选**：日志入库。
- **为什么选它**：日志量远大于记录，保留 14 天、按小时切文件——按小时选文件再线性扫，单次窗口有上限；入库只是多一份写入。文件 transport 改为一律 JSON（开发环境的控制台仍是彩色人读格式）。
- **何时重新考虑**：需要跨请求全文检索时。

### 决策 11：服务版本由构建注入

- **备选**：运行时读 `.git`。
- **为什么选它**：生产从 `dist` 起，仓库未必在。`config/vite.server.ts` 加 `define: { __LANGVIS_GIT_SHA__ }`（`git rev-parse --short HEAD`）；开发环境（tsx）回退到启动时 `execSync`，拿不到就 `dev`。
- **何时重新考虑**：无。

### 决策 12：拆除一步到位

- **备选**：留 SDK 只关导出。
- **为什么选它**：死代码没人维护，留着就是下一个人的问号。拆：`src/server/tracing.ts` 与入口的 import、`src/server/utils/otel.ts`、`modules/job/application/metrics.ts`、四处 span、`ToolLatencyTracker` 的耗时日志、`WinstonInstrumentation` 的 OTLP transport、`.env.example` 的 OTel 块、十四个 `@opentelemetry/*` 依赖、`tests/server/otel-tracegen.test.ts`。两处依赖内存 span 的断言改为断言记录端口。
- **何时重新考虑**：决策 1 的条件。

### 决策 13：全局开关放用户设置，按运行生效

- **备选**：环境变量 `LANGVIS_OBSERVABILITY=off`（要重启）；或一个独立的系统配置表。
- **为什么选它**：负责人要的是动态开关——为日后的单机模式（缓存换内存版、库换嵌入式）留性能余地，不能靠重启。`settings` 已是每用户一行、有现成的读写接口，单用户下用户级就是全局；关掉只影响自己的运行，在途运行按开始时的状态跑完，不留半截记录。读法：运行开始时按 `userId` 查一次（主键），结果缓存在 recorder 的 `Map` 里，设置更新时经 `signals 'settings.updated'` 失效；`LlmProvider` 在估算前经全局帮助函数 `observabilityEnabled(userId)` 判断——估算是一次 BPE，关掉时连这一步也省。
- **何时重新考虑**：多用户下要按系统统一关时，把开关挪到系统配置。

### 决策 14：记录表与业务表同库，拆库留作待办

- **备选**：现在就给记录表单独开一个库或 schema。
- **为什么选它**：日志类的表放业务库里，顾虑是量——膨胀、vacuum、备份体积。单用户量级一天几千行、随会话级联删除，现在拆是过度设计；拆库的成本已经被压到最低：六张表的全部访问只有 `run-record.repository.ts` 一个入口，实体单独成组，迁到独立库或 schema 时换的是 repository 的数据源，不是业务代码。触发条件写进 §12：批量归档或自编码实验上量、或单机模式落地之前。
- **何时重新考虑**：见 §12 待办。

### 决策 15：不平替既有的用量——控制面与窗口占用继续用估算，记录另起一套

- **备选**：把预算闸的累计用量换成服务商回报；把 `loop_usage` / `conversation_usage` 改成读记录。
- **为什么选它**：既有的「用量」是三样不同的东西。预算闸（`cumulative-budget-hook.ts:24`，`usagePool.consumed += estimateTokens(ctx.projected)`）是控制面——spec 规定记录不改变守卫的判断，而且服务商可能不回报，闸不能依赖它；记录同时记估算与回报，偏差攒够一期再决定闸要不要换（另一个变更）。`loop_usage`（`run-context-projector.ts:119`）与 `conversation_usage` 的 `used / total`（`conversation.service.ts:395-396`）量的是窗口占用——「下一步要发多少」，服务商回报不了这个数，只能估算，所以不动。真正被平替的只有一样：成本核算——今天它不存在（`jobs.tokens` 永远为空），记录是第一份真实的账。
- **何时重新考虑**：记录里的偏差显示估算器系统性偏离（如 CJK 长文下偏差 > 15%）时，先校准估算器；偏差小且服务商稳定回报时，再把闸换成回报值。

## 3. 代码地图

| 位置                                                                                                                                                                                                     | 职责                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/server/modules/observability/observability.module.ts`（新建）                                                                                                                                       | `@Global`：注册控制器与全部 provider；`OBSERVABILITY_PORT` 对外导出，agent / job / conversation 不必 import 本模块                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `src/server/modules/observability/observability.controller.ts`（新建）                                                                                                                                   | 七个只读接口，契约见 [tech.api.md](tech.api.md)；查询 DTO 在 `src/shared/dto/controller/observability.dto.ts`                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `src/server/modules/observability/observability.di-tokens.ts`（新建）                                                                                                                                    | `OBSERVABILITY_PORT`（写侧）、`RUN_RECORD_REPOSITORY`、`RUN_QUERY_PORT`、`LOG_READER`——跨限界上下文只经 symbol（项目约定）                                                                                                                                                                                                                                                                                                                                                                                                           |
| `src/server/shared/observability-policy.ts`（新建）                                                                                                                                                      | 全部阈值与开关，集中声明、带默认值（清单见 §8）；放 shared 是因为 DataSource 配置也要读慢查询阈值                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `src/server/shared/run-telemetry.ts`（新建）                                                                                                                                                             | `RunTelemetry` 契约（`mark` / `meta` / `observe` / `io` / `slowQuery`）与 `noopTelemetry`——agent 的循环与 observability 的记录器都只认它                                                                                                                                                                                                                                                                                                                                                                                             |
| `src/server/utils/record-err.ts`（新建）                                                                                                                                                                 | 失败日志的唯一入口 `recordErr(scope, err, meta, { level, message })`：错误归一化（`ErrRecord`，堆栈截到 `errorStackMaxLines`）、节点键并列、写成才发 `log.failure`、自身绝不抛；`stripStack` 去掉合成错误与我们自己抛的错误的栈；调用点是各失败现场——`tool-call.entity.ts`（工具失败）、`agent-run-executor.ts`（运行失败）、`react-loop.ts`（解析失败，warn）、`llm.provider.ts`（模型调用失败）、`job-runner.ts` / `job-watchdog.ts`（作业崩溃 / 收回）、`errorHandler.ts`（请求 500）、`index.ts`（进程级）、三个记录器（写失败） |
| `src/server/shared/observability-flag.ts`（新建）                                                                                                                                                        | 全局开关的按用户缓存：`observabilityEnabled(userId)` 同步读（信号处理器用，缺省按开着）、`loadObservabilityFlag` 异步读（运行开始用）；`settings.updated` 失效                                                                                                                                                                                                                                                                                                                                                                       |
| `src/server/shared/job-health.ts`（新建，从 job 挪来）                                                                                                                                                   | 作业脊柱的进程内健康值：队列深度、最近一次租约收回——采样器与健康快照读它                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `src/server/modules/observability/domain/port/observability.port.ts`（新建）                                                                                                                             | 写侧 `ObservabilityPort`（`runStarted` / `finalize` / `closeInterrupted` / `deleteByRootJob` / `io` / `runUsageFor`）与 `nullObservability`                                                                                                                                                                                                                                                                                                                                                                                          |
| `src/server/modules/observability/domain/port/run-record.repository.port.ts`、`run-query.port.ts`（新建）                                                                                                | 写侧与读侧的仓储契约                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `src/server/modules/observability/application/run-recorder.ts`（新建）                                                                                                                                   | 每运行一个缓冲与一条串行写链：九段按进程内序号切（标记与 io 同一计数，同一毫秒也不重不漏）、工具调用与压缩行、用量累计、终态刷写（上限 `flushTimeoutMs`）、吞错计数、刷写超时标 `incomplete`；订阅 `hitl.submitted` / `db.slowQuery` / `log.failure`——失败节点到了终态还没人记过日志就补一条                                                                                                                                                                                                                                         |
| `src/server/modules/observability/application/usage-recorder.ts`（新建）                                                                                                                                 | 订阅 `llm.call`，按 `TraceContext` 归属到运行 / 步 / 工具调用（工具内的非流式调用记为 `metadata`），写 `run_model_calls`                                                                                                                                                                                                                                                                                                                                                                                                             |
| `src/server/modules/observability/application/request-trace-recorder.ts`（新建）                                                                                                                         | 订阅 `http.response`，有 `turnId` 或 `jobId` 的写 `request_traces`                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `src/server/modules/observability/application/observability.service.ts`（新建）                                                                                                                          | 读侧编排：列表 / 详情 / 链路 / 日志（归属）/ 聚合（维度白名单、分组上限）/ 健康快照                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `src/server/modules/observability/infrastructure/persistence/run-record.repository.ts`（新建）                                                                                                           | 写：插入、守卫 UPDATE、批量插入、链路 upsert、按根作业删、孤儿计数、最近作业用量                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `src/server/modules/observability/infrastructure/persistence/run-query.repository.ts`（新建）                                                                                                            | 读：列表（窗口按结束时间，在途的按开始时间）/ 详情 / 链路的原生 SQL；七个指标的聚合（维度 → 表达式白名单，值走参数）                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `src/server/modules/observability/infrastructure/log-file.reader.ts`（新建）                                                                                                                             | 按小时选 `logs/langvis-YYYY-MM-DD-HH.log` 与 `.gz`，流式扫、按 traceId 过滤、上限与截断                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `src/server/modules/observability/infrastructure/process-sampler.ts`（新建）                                                                                                                             | `perf_hooks` 事件循环延迟、内存、HTTP 计数（`/api/` 路由模板）、队列深度、`job.ended` 终态计数；每 10 秒发布到 Redis `obs:instance:<id>`（TTL 30s）                                                                                                                                                                                                                                                                                                                                                                                  |
| `src/server/infrastructure/database/slow-query.logger.ts`（新建）                                                                                                                                        | TypeORM `Logger` 实现，只实现 `logQuerySlow` → `signals.emit('db.slowQuery')`；字面量换占位、截断                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `src/shared/entities/{RunRecord,RunStep,RunModelCall,RunToolCall,RunCompaction,RequestTrace}.ts`（新建）                                                                                                 | 六张表的实体，列见 §4                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `src/server/db-migrations/1788134400013-Observability.ts`、`…014-ObservabilityUserIds.ts`、`…015-ObservabilitySwitch.ts`（新建）+ `index.ts` 追加                                                        | 0013 建六表与索引、`jobs` 加 `traceId` 删 `tokens`、`conversations` 加 `source` 并回填；0014 用户 id 列对齐 varchar(64)；0015 `settings.observabilityEnabled`                                                                                                                                                                                                                                                                                                                                                                        |
| `src/server/utils/trace-context.ts`（改）                                                                                                                                                                | `requestId → traceId`；新增 `turnId?` / `jobId?`；`forkTraceStore`、`bindRun(runId, gen)`、`runBackground`                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `src/server/middleware/requestId.ts`（改）                                                                                                                                                               | 追踪标识只算一次（`req.id` 先定再进 `TraceContext.run`，日志与响应头同一个值）；`res.on('close')` 发 `http.response`（路由模板、状态码、时长、turnId / jobId）；访问日志的请求头任何环境都不带 cookie / authorization                                                                                                                                                                                                                                                                                                                |
| `src/server/utils/logger.ts`（改）                                                                                                                                                                       | 文件 transport 一律 `jsonFormat`（目录 `LANGVIS_LOG_DIR`，缺省 `logs/`；测试不落文件）；注入 `traceId` / `jobId`；控制台把 `error.stack` 另起一行打印；删 OTel 注入                                                                                                                                                                                                                                                                                                                                                                  |
| `src/server/utils/version.ts`（新建）+ `config/vite.server.ts`（改）                                                                                                                                     | `SERVICE_VERSION` = 构建注入的提交号，开发回退 `git rev-parse`                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `src/server/shared/signal.ts`（改）                                                                                                                                                                      | `SignalMap` 新增 `http.response` / `settings.updated` / `llm.call` / `db.slowQuery` / `hitl.submitted` / `job.reclaimed` / `job.ended` / `log.failure`                                                                                                                                                                                                                                                                                                                                                                               |
| `src/shared/types/observability.ts`（新建）、`src/shared/types/events.ts`（改）                                                                                                                          | 信号载荷与六张记录的类型；`INFRA_ERROR_CODES` 收成共享、`tool_error` 加 `category`、`conversation_usage` 帧加 `runUsage`                                                                                                                                                                                                                                                                                                                                                                                                             |
| `src/server/infrastructure/database/datasource-options.ts`（改）                                                                                                                                         | `maxQueryExecutionTime: observabilityPolicy.slowQueryMs`，`logger: new SlowQueryLogger()`；注册六个实体                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `src/server/infrastructure/llm/llm.provider.ts`（改）                                                                                                                                                    | `chat` / `chatContent` 传 `stream_options.include_usage`、读 `usage`（流式在 `finish_reason` 之后那一块，要用量就再读一块）、估算兜底；`chat` / `chatContent` / `embed` 结束时发 `llm.call`（含失败）；服务商 400 提到 `stream_options` 时按模型记下、立刻去掉重发；删 span 与计数器                                                                                                                                                                                                                                                 |
| `src/shared/types/provider.ts`（改）                                                                                                                                                                     | `ModelDefinition.streamUsage?: boolean`（缺省 true）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `src/server/modules/agent/domain/port/agent-run-context.port.ts`（改）                                                                                                                                   | `AgentRunContext.telemetry: RunTelemetry`（默认 no-op）；`LaunchParams.parentRunId?` / `submittedAt?` / `loadMs?`                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `src/server/modules/agent/application/service/react-loop.ts`（改）                                                                                                                                       | 遥测标记：`stepStart` / `projected` / `chatStart` / `chatDone` / `committed` / `parsed`（或 `parseFailed`）/ `reviewed` / `toolsDone`；解析失败与空响应 `meta`；守卫的决定与闸 `meta`                                                                                                                                                                                                                                                                                                                                                |
| `src/server/modules/agent/domain/model/hook.ts`（改）                                                                                                                                                    | `StopLoop` / `ContinueTick` 可带 `gate`（budget / stuck / iterations）                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `src/server/modules/agent/application/service/agent-run-executor.ts`（改）                                                                                                                               | `createRun` 向记录器报到（任务类别、参数、预算、版本）；`execute` 改 `TraceContext.bindRun`；事件循环里 `observe`，终态事件也 observe；`finally` 刷写；删 span 与 `ToolLatencyTracker`                                                                                                                                                                                                                                                                                                                                               |
| `src/server/modules/agent/application/service/tool-latency-tracker.ts`（删）                                                                                                                             | 职责并入 recorder 的 `observe`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `src/server/modules/agent/domain/model/tool-output-pipeline.ts`（改）                                                                                                                                    | `report` 只收口，不再开 span 记时延                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `src/server/modules/agent/application/tools/register-tool.ts`、`src/server/modules/agent/infrastructure/authorization.provider.ts`、`src/server/modules/agent/domain/errors/{index,error-code}.ts`（改） | 新增 `ToolInputError` / `PermissionDeniedError`；`toolFailureCategory` 把错误映成失败类别、`toolFailureLevel` 定它的日志级别，`tool_error` 事件带 `category`                                                                                                                                                                                                                                                                                                                                                                         |
| `src/server/modules/agent/application/service/agent-engine.ts`（改）                                                                                                                                     | `submitInput` 发 `hitl.submitted`（目标 run 与提交人）                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `src/server/modules/agent/implementations/tools/CallSubagents/index.ts`（改）                                                                                                                            | 派生时传 `parentRunId: ctx.run.runId`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `src/server/modules/job/application/job-runner.ts`（改）                                                                                                                                                 | `run()` 在作业 traceId 的 `TraceContext.run` 里跑；装镜像计时经 `LaunchParams.loadMs`；四处 `eventRepo.append` 与两处 `stream.append` 经 `timed()` 报 `io`；`finalize` 发 `job.ended`                                                                                                                                                                                                                                                                                                                                                |
| `src/server/modules/job/application/job-scheduler.ts`、`job-watchdog.ts`（改）                                                                                                                           | 队列深度写 `jobHealth`；看门狗在 `runBackground` 里跑，收回后 `closeInterrupted` 并发 `job.reclaimed`                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `src/server/modules/job/application/job-streamer.ts`、`job.controller.ts`、`human-input.controller.ts`（改）                                                                                             | 挂流 / start / retry / cancel / human-input 把 `turnId` / `jobId` 写回请求上下文——请求结束落 request_traces                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `src/server/modules/job/application/metrics.ts`（删）                                                                                                                                                    | 指标改由记录算                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `src/server/modules/conversation/application/service/conversation.service.ts`、`contracts.ts`、`conversation.repository.ts`（改）                                                                        | `newJob` 写 `traceId`；`usageFrame` 带 `runUsage`；rewind 按 `rootJobId` 删记录；创建会话带 `source`                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `src/server/modules/settings/*`、`src/shared/entities/Settings.ts`、`src/shared/dto/controller/settings.dto.ts`（改）                                                                                    | `observabilityEnabled`（默认 true）；更新前先确保有行；更新后发 `settings.updated`；`SETTINGS_REPOSITORY` 对外导出                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `src/server/app.module.ts`（改）                                                                                                                                                                         | 注册 `ObservabilityModule`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

**约定**

- 跨限界上下文只经 `OBSERVABILITY_PORT`（SCREAMING symbol）与 `signals`；agent 与 job 的代码不 import observability 的实现。
- 记录写入只用普通 repository 调用，不开 `transaction()`——`typeorm-transactional` 的 ALS 会把写挂进外层事务，recorder 的写链要在 `runInTransaction` 之外发起（`execute` 的生成器体内没有被事务包裹，直接写即可；不要在 `eventRepo.append` 的同一事务里写记录）。
- id 用 `generateId`（`mc_` / `stp_` / `cmp_`；步 id 也可由 `runId + seq` 推导，不强制）；时间用应用时钟 `new Date()`，与全库一致。
- 对其他模块基线的影响已对账（同一次提交）：react-loop 与 context 技术方案的「两个接缝」改为三个；jobs 技术方案的指标、`tokens` 与 `metrics.ts`；tools 技术方案的 `report` 与错误类；conversation 技术方案的 `source`；hitl 技术方案的 `answeredBy`；user 技术方案的请求上下文；jobs 接口契约的 `conversation_usage` 帧见 [tech.frontend.md](tech.frontend.md) §3.1。

## 4. 数据模型

全部 camelCase 带引号标识符（无命名策略），时间戳 `timestamp` 无默认值（应用时钟），与现有实体一致。

**run_records**（一行一次运行）

| 字段                                               | 类型                                                     | 说明                                                                                        |
| -------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| id                                                 | varchar(16) PK                                           | 运行 id：作业运行 = 作业 id（`job_…`），子运行 `run_…`                                      |
| conversationId                                     | varchar(16) NOT NULL，FK conversations ON DELETE CASCADE |                                                                                             |
| rootJobId                                          | varchar(16) NULL                                         | 作业运行 = 自身作业 id；子运行继承父                                                        |
| jobId                                              | varchar(16) NULL                                         | 作业运行 = 作业 id；子运行 NULL。无 FK——子运行没有作业行                                    |
| parentRunId                                        | varchar(16) NULL，FK run_records ON DELETE CASCADE       |                                                                                             |
| traceId                                            | varchar(64) NULL                                         | 作业行带的追踪标识；无请求来源的为 NULL                                                     |
| userId                                             | varchar(64) NOT NULL                                     | 归属，列表与聚合按它过滤；与 `conversations.userId` 同型（better-auth 的用户 id 不是 UUID） |
| source                                             | varchar(16) NOT NULL                                     | `cli` / `web` / `email`                                                                     |
| preset                                             | varchar(64) NOT NULL                                     | `runtimeConfig.tools.preset`                                                                |
| workdirType                                        | varchar(16) NOT NULL                                     | `repo` / `archive` / `temp` / `other`                                                       |
| modelId                                            | varchar(128) NOT NULL                                    | `runtimeConfig.model.modelId`                                                               |
| serviceVersion                                     | varchar(64) NOT NULL                                     |                                                                                             |
| params                                             | jsonb NOT NULL                                           | 运行参数快照：`model` / `context` / `guard` / `approval` / `tools` 五段原值                 |
| budget                                             | jsonb NOT NULL                                           | `contextBudget` 的推导结果（`windowTokens` / `thresholdTokens` / `toolOutputCapTokens`）    |
| status                                             | varchar(16) NOT NULL                                     | `running` / `completed` / `guard_answered` / `cancelled` / `failed` / `interrupted`         |
| endErrorCode                                       | varchar(32) NULL                                         | `classifyError` 的码                                                                        |
| cancelSource                                       | varchar(16) NULL                                         | `user` / `watchdog` / `parent`                                                              |
| guardGate                                          | varchar(16) NULL                                         | 代答的闸：`budget` / `stuck` / `iterations`                                                 |
| submittedAt                                        | timestamp NULL                                           | 作业 `createdAt`；子运行 NULL                                                               |
| startedAt                                          | timestamp NOT NULL                                       |                                                                                             |
| firstChunkAt                                       | timestamp NULL                                           | 第一片思想或正文                                                                            |
| endedAt                                            | timestamp NULL                                           |                                                                                             |
| queueWaitMs                                        | int NULL                                                 | `startedAt − submittedAt`                                                                   |
| loadMs                                             | int NULL                                                 | 装镜像（`findByConversationId`）耗时                                                        |
| durationMs                                         | int NULL                                                 |                                                                                             |
| steps / toolCalls / parseFailures / emptyResponses | int NOT NULL，默认 0                                     | 计数（只数本运行）                                                                          |
| promptTokens / completionTokens                    | bigint NOT NULL，默认 0                                  | 服务商回报的用量（只数本运行）；`cachedTokens` bigint NULL（无回报即 NULL）                 |
| estPromptTokens / estCompletionTokens              | bigint NOT NULL，默认 0                                  | 估算用量                                                                                    |
| usageSource                                        | varchar(16) NOT NULL                                     | `provider` / `estimate` / `mixed` / `none`                                                  |
| incomplete                                         | boolean NOT NULL，默认 false                             | 终态刷写超时或失败                                                                          |
| createdAt / updatedAt                              | timestamp NOT NULL                                       |                                                                                             |

**run_steps**（一行一步）

| 字段                                                                                                         | 类型                                                                       | 说明                                              |
| ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- | ------------------------------------------------- |
| id                                                                                                           | varchar(16) PK                                                             |                                                   |
| runId                                                                                                        | varchar(16) NOT NULL，FK run_records ON DELETE CASCADE；UNIQUE(runId, seq) |                                                   |
| seq                                                                                                          | int NOT NULL                                                               | 步序号，从 1 起                                   |
| startedAt                                                                                                    | timestamp NOT NULL                                                         |                                                   |
| totalMs / projectMs / chatTtftMs / chatStreamMs / parseMs / guardMs / toolsMs / persistMs / pushMs / otherMs | int NOT NULL                                                               | 九段之和 = totalMs                                |
| viewTokens / viewWindowTokens                                                                                | int NOT NULL                                                               | 本步发给模型的视图估算与窗口大小                  |
| stepsSinceCompaction                                                                                         | int NOT NULL                                                               | 距上次压缩的步数；没压缩过 = seq − 1              |
| emptyResponse                                                                                                | boolean NOT NULL                                                           |                                                   |
| parseFailed                                                                                                  | boolean NOT NULL                                                           |                                                   |
| parseError                                                                                                   | text NULL                                                                  |                                                   |
| rawText                                                                                                      | text NULL                                                                  | 只在解析失败或空响应时写，上限 `rawTextMaxChars`  |
| guardDecision                                                                                                | varchar(16) NOT NULL                                                       | `pass` / `continue` / `stop`                      |
| guardGate                                                                                                    | varchar(16) NULL                                                           |                                                   |
| slowQueries                                                                                                  | jsonb NOT NULL，默认 `[]`                                                  | `[{ ms, sql }]`，每步最多 `slowQueriesPerStep` 条 |

**run_model_calls**（一行一次对服务商的调用）

| 字段                                           | 类型                                                 | 说明                                                             |
| ---------------------------------------------- | ---------------------------------------------------- | ---------------------------------------------------------------- |
| id                                             | varchar(16) PK                                       |                                                                  |
| runId                                          | varchar(16) NULL，FK run_records ON DELETE CASCADE   | 运行之外的调用为 NULL                                            |
| stepSeq                                        | int NULL                                             |                                                                  |
| conversationId                                 | varchar(16) NULL，FK conversations ON DELETE CASCADE |                                                                  |
| traceId                                        | varchar(64) NULL                                     |                                                                  |
| toolCallId                                     | varchar(16) NULL                                     | 工具内发起的调用                                                 |
| kind                                           | varchar(16) NOT NULL                                 | `chat` / `compaction` / `embedding` / `metadata` / `tts` / `stt` |
| providerId / modelId                           | varchar(64) / varchar(128) NOT NULL                  | 注册表的 `providerId` 与 `provider:model` 键                     |
| responseId                                     | varchar(128) NULL                                    | 服务商的对账标识                                                 |
| finishReason                                   | varchar(32) NULL                                     |                                                                  |
| attempts                                       | int NOT NULL，默认 1                                 | 透明重试次数 + 1                                                 |
| promptTokens / completionTokens / cachedTokens | int NULL                                             | 服务商回报；没回报即 NULL                                        |
| estPromptTokens / estCompletionTokens          | int NULL                                             | `estimateTokens`                                                 |
| usageSource                                    | varchar(16) NOT NULL                                 | `provider` / `estimate` / `none`（tts / stt 没有量）             |
| ttftMs                                         | int NULL                                             | 流式调用才有                                                     |
| durationMs                                     | int NOT NULL                                         |                                                                  |
| status                                         | varchar(16) NOT NULL                                 | `ok` / `error`                                                   |
| errorCode                                      | varchar(32) NULL                                     |                                                                  |
| units                                          | jsonb NULL                                           | 非文本调用的计量：`{ texts }` / `{ chars }` / `{ audioSeconds }` |
| createdAt                                      | timestamp NOT NULL                                   |                                                                  |

**run_tool_calls**（一行一次工具调用）

| 字段            | 类型                                                   | 说明                                                                                                                                                         |
| --------------- | ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| id              | varchar(16) PK                                         | `ToolCall` 的 id（`tc_…`）                                                                                                                                   |
| runId           | varchar(16) NOT NULL，FK run_records ON DELETE CASCADE |                                                                                                                                                              |
| stepSeq         | int NOT NULL                                           |                                                                                                                                                              |
| name            | varchar(64) NOT NULL                                   |                                                                                                                                                              |
| args            | jsonb NOT NULL                                         | 模型给的参数原值                                                                                                                                             |
| status          | varchar(16) NOT NULL                                   | `completed` / `failed`                                                                                                                                       |
| failureCategory | varchar(16) NULL                                       | `invalid_input`（`ToolInputError`）/ `execution` / `timeout`（`classifyError` 为 `timeout`）/ `denied`（`PermissionDeniedError`）/ `cancelled`（信号已中止） |
| errorCode       | varchar(32) NULL                                       | `tool_error` 上的码                                                                                                                                          |
| error           | text NULL                                              | 摘要，上限 2000 字符                                                                                                                                         |
| digest          | jsonb NULL                                             | `tool_result` 的 digest                                                                                                                                      |
| durationMs      | int NOT NULL                                           | `tool_call` 到 `tool_result` / `tool_error`                                                                                                                  |
| offloaded       | boolean NOT NULL                                       | 产出超限落盘                                                                                                                                                 |
| answeredBy      | varchar(64) NULL                                       | `hitl.submitted` 带来的用户 id                                                                                                                               |
| startedAt       | timestamp NOT NULL                                     |                                                                                                                                                              |

**run_compactions**（一行一次压缩）

| 字段                       | 类型                                                   | 说明                        |
| -------------------------- | ------------------------------------------------------ | --------------------------- |
| id                         | varchar(16) PK                                         |                             |
| runId                      | varchar(16) NOT NULL，FK run_records ON DELETE CASCADE |                             |
| stepSeq                    | int NOT NULL                                           |                             |
| scope                      | varchar(16) NOT NULL                                   | `context_compacted.scope`   |
| cutSeq                     | bigint NOT NULL                                        | `compact` 工件的切点        |
| beforeTokens / afterTokens | int NOT NULL                                           |                             |
| archivePath                | text NULL                                              |                             |
| modelCallId                | varchar(16) NULL                                       | 压缩那次 `chatContent` 的行 |
| durationMs                 | int NOT NULL                                           |                             |
| createdAt                  | timestamp NOT NULL                                     |                             |

**request_traces**（一行一个与作业相关的请求）

| 字段                       | 类型                                                 | 说明                                                     |
| -------------------------- | ---------------------------------------------------- | -------------------------------------------------------- |
| traceId                    | varchar(64) PK                                       |                                                          |
| userId                     | varchar(64) NULL                                     |                                                          |
| method / route / path      | varchar(8) / varchar(256) / varchar(1024) NOT NULL   | `route` 是模板（`POST /api/chat/start/:conversationId`） |
| mode                       | varchar(8) NOT NULL                                  | `http` / `sse`                                           |
| statusCode                 | int NULL                                             |                                                          |
| startedAt                  | timestamp NOT NULL                                   |                                                          |
| durationMs                 | int NULL                                             | 流连接 = 存活时长                                        |
| conversationId             | varchar(16) NULL，FK conversations ON DELETE CASCADE |                                                          |
| turnId / jobId / rootJobId | varchar(16) NULL                                     | 有 `turnId` 或 `jobId` 才落行                            |
| userAgent                  | varchar(256) NULL                                    |                                                          |
| error                      | text NULL                                            | 未捕获异常的消息                                         |

**既有表的改动**

- `jobs`：加 `traceId varchar(64) NULL`（`idx_jobs_trace`）；删 `tokens`（从未写入，无读者）。
- `conversations`：加 `source varchar(16) NOT NULL`；回填规则——`workspacePath` 非空 → `cli`，否则 `web`。

**索引**：`run_records` —— `idx_run_records_conversation(conversationId, createdAt)`、`idx_run_records_root_job(rootJobId)`、`idx_run_records_ended(endedAt) WHERE status <> 'running'`、`idx_run_records_created(createdAt)`、`idx_run_records_trace(traceId)`、`idx_run_records_model(modelId, createdAt)`、`idx_run_records_version(serviceVersion, createdAt)`；`run_steps` —— UNIQUE(runId, seq)；`run_model_calls` —— `(runId)`、`(conversationId, createdAt)`、`(createdAt)`、`(modelId, createdAt)`；`run_tool_calls` —— `(runId)`、`(createdAt)`、`(name, createdAt)`；`run_compactions` —— `(runId)`；`request_traces` —— `(turnId, startedAt)`、`(conversationId, startedAt)`、`(jobId)`。

**保留**：全部随会话级联；运行之外且无会话归属的模型调用（如语音转写接口）不删——量极小，账单对账要用。

**关键查询**

聚合类查询共同的路径：`run_records` 按 `userId` 与 `endedAt` 窗口过滤（`idx_run_records_ended`，部分索引），再按 `runId` 连到子表（UNIQUE(runId, seq) 或 (runId) 索引）。单用户一周约百次运行、数千行步与调用，预期都是几十毫秒以内。

**Q1：环节分位**（`stats?metric=stepPhases`，服务 spec §5.2 跨运行聚合）— 命中 `idx_run_records_ended` + `run_steps` UNIQUE，预期扫 ~5k 行、< 50 ms

```sql
SELECT r."modelId" AS model,
       count(*) AS steps,
       percentile_cont(0.5)  WITHIN GROUP (ORDER BY s."totalMs")    AS total_p50,
       percentile_cont(0.95) WITHIN GROUP (ORDER BY s."totalMs")    AS total_p95,
       percentile_cont(0.5)  WITHIN GROUP (ORDER BY s."chatTtftMs") AS ttft_p50,
       percentile_cont(0.95) WITHIN GROUP (ORDER BY s."chatTtftMs") AS ttft_p95
       -- project / chatStream / parse / guard / tools / persist / push / other 同形
FROM run_steps s
JOIN run_records r ON r.id = s."runId"
WHERE r."userId" = $1 AND r."endedAt" >= $2 AND r."endedAt" < $3
GROUP BY 1;
```

**Q2：工具失败率**（`metric=toolFailures`）— 同一路径

```sql
SELECT t.name AS tool,
       count(*) AS calls,
       count(*) FILTER (WHERE t.status = 'failed') AS failures,
       count(*) FILTER (WHERE t."failureCategory" = 'invalid_input') AS invalid_input,
       count(*) FILTER (WHERE t."failureCategory" = 'execution')     AS execution,
       count(*) FILTER (WHERE t."failureCategory" = 'timeout')       AS timeout,
       count(*) FILTER (WHERE t."failureCategory" = 'denied')        AS denied,
       count(*) FILTER (WHERE t."failureCategory" = 'cancelled')     AS cancelled
FROM run_tool_calls t
JOIN run_records r ON r.id = t."runId"
WHERE r."userId" = $1 AND r."endedAt" >= $2 AND r."endedAt" < $3
GROUP BY 1;
```

**Q3：解析失败率**（`metric=parseFailures`），「是否压缩后」是内含列

```sql
SELECT r."modelId" AS model, r.preset,
       count(*) AS steps,
       count(*) FILTER (WHERE s."parseFailed") AS parse_failures,
       count(*) FILTER (WHERE s."stepsSinceCompaction" > 0) AS post_compaction_steps,
       count(*) FILTER (WHERE s."parseFailed" AND s."stepsSinceCompaction" > 0) AS post_compaction_failures
FROM run_steps s
JOIN run_records r ON r.id = s."runId"
WHERE r."userId" = $1 AND r."endedAt" >= $2 AND r."endedAt" < $3
GROUP BY 1, 2;
```

**Q4：用量汇总**（`metric=usage`）— 命中 `idx_run_model_calls_created`，运行之外的调用按「无会话归属」对所有人可见

```sql
SELECT date_trunc('day', m."createdAt" AT TIME ZONE 'UTC') AS day, m."modelId" AS model, m.kind,
       count(*) AS calls,
       sum(m."promptTokens")      AS prompt_tokens,
       sum(m."completionTokens")  AS completion_tokens,
       sum(m."cachedTokens")      AS cached_tokens,
       sum(m."estPromptTokens")   AS est_prompt_tokens,
       sum(m."estCompletionTokens") AS est_completion_tokens,
       count(*) FILTER (WHERE m."usageSource" = 'provider') AS provider_calls,
       count(*) FILTER (WHERE m."usageSource" = 'estimate') AS estimate_calls
FROM run_model_calls m
LEFT JOIN conversations c ON c.id = m."conversationId"
WHERE (m."conversationId" IS NULL OR c."userId" = $1) AND m."createdAt" >= $2 AND m."createdAt" < $3
GROUP BY 1, 2, 3;
```

**Q5：排队等待**（`metric=queueWait`）

```sql
SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY r."queueWaitMs") AS p50,
       percentile_cont(0.95) WITHIN GROUP (ORDER BY r."queueWaitMs") AS p95,
       max(r."queueWaitMs") AS max
FROM run_records r
WHERE r."userId" = $1 AND r."endedAt" >= $2 AND r."endedAt" < $3 AND r."jobId" IS NOT NULL;
```

**Q6：一条链路**（`GET /traces/:traceId`）— 四条主键 / 索引直查

```sql
SELECT * FROM request_traces WHERE "traceId" = $1 AND "userId" = $2;
SELECT id, "turnId", attempt, status, reason, "errorCode", "createdAt", "startedAt", "finishedAt", "ttftMs"
  FROM jobs WHERE "traceId" = $1;
SELECT * FROM run_records WHERE "rootJobId" = ANY($3) ORDER BY "startedAt";
SELECT * FROM run_steps WHERE "runId" = ANY($4) ORDER BY seq;
```

**Q7：按轮次列链路**（`GET /traces?turnId=`）— 命中 `idx_request_traces_turn`

```sql
SELECT * FROM request_traces
WHERE "turnId" = $1 AND "userId" = $2
ORDER BY "startedAt" DESC LIMIT $3 OFFSET $4;
```

**Q8：代答率**（`metric=guardAnswers`）— 只数作业运行

```sql
SELECT "guardGate" AS gate,
       count(*) FILTER (WHERE status = 'guard_answered') AS guard_answers,
       count(*) AS runs
FROM run_records
WHERE "userId" = $1 AND "endedAt" >= $2 AND "endedAt" < $3 AND "jobId" IS NOT NULL
GROUP BY 1;
```

列表查询（`GET /runs`）按过滤条件拼 WHERE：会话走 `idx_run_records_conversation`，时间走 `idx_run_records_ended`，模型走 `idx_run_records_model`，其余过滤在已缩小的集合上过滤，排序在内存里做。

## 5. 核心流程

**状态机**——`run_records.status`，与 spec §3「结束原因」四类一一对应：`completed` = 回答送达，`guard_answered` = 代答，`cancelled` = 取消，`failed` / `interrupted` = 错误。

```mermaid
stateDiagram-v2
    state "running" as Running
    state "completed" as Completed
    state "guard_answered" as GuardAnswered
    state "cancelled" as Cancelled
    state "failed" as Failed
    state "interrupted" as Interrupted
    [*] --> Running: AgentRunExecutor.execute 开始 / INSERT
    Running --> Completed: response_user 送达 / 执行器 finally 刷写
    Running --> GuardAnswered: 守卫 StopLoop / 执行器 finally 刷写
    Running --> Cancelled: 用户取消或父运行取消 / 执行器 finally 刷写
    Running --> Failed: 抛错且不是基础设施码 / 执行器 finally 刷写
    Running --> Interrupted: 基础设施码（provider / timeout / rate_limited）/ 执行器 finally 刷写
    Running --> Interrupted: 租约过期 / JobWatchdog 收回 / closeInterrupted，WHERE status = 'running'
```

所有转移都是 `UPDATE … WHERE id = $1 AND status = 'running'`；执行器的刷写与看门狗的收回可能竞争，谁先写谁算，后者影响 0 行。

### 场景 A：请求的 traceId 落到作业行，另一实例接上

对应 spec §5.2「追踪标识跟着请求走」。

```mermaid
sequenceDiagram
    autonumber
    participant C as 客户端
    participant MW as RequestIdMiddleware
    participant JC as JobController
    participant CS as ConversationService
    participant PG as PostgreSQL
    participant JR as JobRunner
    participant RTR as RequestTraceRecorder

    C->>MW: POST /api/chat/start/:conversationId（可带 x-request-id）
    MW->>MW: traceId = 入站头或 generateId('req')，TraceContext.run
    MW->>JC: next()（AuthGuard 已通过）
    JC->>CS: startTurn(conversationId, userId, …)
    rect rgba(128, 128, 128, 0.15)
        CS->>PG: INSERT jobs（traceId = TraceContext.traceId）
        CS->>PG: COMMIT
    end
    CS-->>JC: { jobId, turnId }
    JC->>MW: TraceContext.update({ turnId, jobId })
    MW-->>C: 200 { jobId }，响应头 X-Request-Id
    MW-)RTR: res close → signals http.response（含 turnId / jobId）
    Note over JR: 另一实例：调度器认领该作业行
    JR->>PG: UPDATE jobs SET status = 'running' WHERE id = ? AND status = 'pending' RETURNING *
    PG-->>JR: job（含 traceId）
    Note over JR: run() 进入 TraceContext.run({ traceId: job.traceId, runId: job.id })，执行器建 run_records 时 traceId 取自作业行
```

**要点**：`x-request-id` 头沿用、响应头原样带回；重试是新的请求、新的 traceId、新作业行，轮次不变；流连接（`activate`）在 `JobStreamer.attach` 解析出在途作业后写 `turnId` / `jobId`；`cancel` 与 `human-input` 同理。`request_traces` 只落有 `turnId` 或 `jobId` 的请求，`INSERT … ON CONFLICT (traceId) DO NOTHING`。

**异常**：不是本人或会话不存在——`startTurn` 抛 404，没有作业行，`http.response` 不带 `turnId`，不落链路行，但访问日志照常有 traceId。作业由非请求路径创建（没有 TraceContext）时 `traceId` 为 NULL，运行记录的 traceId 随之为 NULL，按轮次与运行 id 仍可查。

### 场景 B：一个 tick 的环节计时

对应 spec §5.2「每一步按环节拆」。标记点在 `react-loop.ts`，`ctx.telemetry` 是 no-op 默认、运行时换成 recorder 的 per-run 对象。

| 标记                     | 位置                                                        | 段                                                                                       |
| ------------------------ | ----------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `stepStart`              | `throwIfAborted` 之后（:89）                                | 步开始                                                                                   |
| `projected`              | `ctx.projector.project(ctx)` 返回后（:92–93）               | `projectMs` = projected − stepStart（含压缩检查与压缩本身）                              |
| `chatStart` / `chatDone` | 调模型前后（:108–135）                                      | `chatTtftMs` 来自 `llm.call` 的 ttft（含重试等待），`chatStreamMs` = chat − ttft         |
| `committed`              | 原话 `commit` 返回后（:150）                                | chatDone → committed 期间运行器量的 persist / push                                       |
| `parsed` / `parseFailed` | `parseResponse` 前后（:155–161）                            | `parseMs`；失败时 `stepMeta` 带 rawText / parseError / viewTokens / stepsSinceCompaction |
| `reviewed`               | `ctx.hooks.review` 之后或捕获 sentinel 时（:166、:184–189） | `guardMs`；StopLoop 记 gate                                                              |
| `toolsDone`              | 工具段结束（:170–182）                                      | `toolsMs` = 墙钟 − 期间运行器量的 persist / push                                         |

```mermaid
sequenceDiagram
    autonumber
    participant JR as JobRunner
    participant RL as ReactLoop
    participant LLM as LlmProvider
    participant LG as LoopGuards
    participant RR as RunRecorder
    participant PG as PostgreSQL
    participant RS as Redis 作业流

    JR->>RL: next()
    Note over RL: stepStart → project → mark projected
    RL->>LLM: chat(model, { messages })
    LLM-->>RL: 首片 → 流结束 { content, responseId }
    LLM-)RR: signals llm.call（kind / 用量 / attempts / ttftMs）
    RL->>RL: commit(round) → yield
    rect rgba(128, 128, 128, 0.15)
        RL->>JR: yield round
        JR->>PG: eventRepo.append(assistant_output)（含咨询锁）
        JR->>RS: stream.append + channels.publish
        JR->>RL: next()——两段耗时经 io('persist' / 'push') 报给 RR
    end
    RL->>RL: parseResponse → mark parsed（失败则 stepMeta，原文与错误进记录）
    RL->>LG: hooks.review(ctx)
    alt 守卫拦下
        LG-->>RL: 代答 text_chunk + StopLoop
        RL->>RR: mark reviewed（gate）
    else 放行
        RL->>RL: 执行工具（ToolCall → ToolOutputPipeline）
        RL->>RR: observe(tool_call / tool_result / tool_error)——args、digest、失败类别
        RL->>RL: commit(result) → yield（运行器落库，同上）
        RL->>RR: mark toolsDone
    end
    RL->>RR: stepDone：按标记与 persist / push 算九段
    RR->>PG: INSERT run_steps（串行写链，业务事务之外）
```

**要点**

- 运行器的四处 `eventRepo.append`（:182 / :195 / :207 / :215）与两处 `stream.append`（:231 / :319）各包一层计时，报 `io(kind, ms)`；recorder 把与当前段重叠的扣出来——`commit` 挡住的那段是 persist + push，工具段里结果落库的那几次同样扣回，余数进 `otherMs`。
- 模型调用行由 `usage-recorder.ts` 订阅 `llm.call` 写入，归属靠 `TraceContext`（`bindRun` 的分支保证 `runId` 不会串到父或子），当前步与当前工具调用由 recorder 的 per-run 状态提供。
- 工具调用的时长 = `tool_call` 到 `tool_result` / `tool_error` 的事件 `at` 之差（今天 `ToolLatencyTracker` 的算法，日志改记录）；`ask_user` 的 `answeredBy` 来自 `hitl.submitted`。
- 慢查询：`SlowQueryLogger.logQuerySlow(time, query)` → `signals db.slowQuery`；语句摘要去掉字面量（引号串与数字换成 `?`）、压空白、截到 200 字符；recorder 挂到当前步的 `slowQueries`，每步最多 10 条。
- 压缩：`context_compacted` 事件 → `run_compactions` 行；压缩那次 `chatContent` 是 `kind = compaction` 的模型调用行，其 `durationMs` 与 `modelCallId` 相连。压缩耗时同时算在 `projectMs` 里（它在投影段内），聚合时两边都能看到。

**异常**：进程在运行中死亡——记录停在 `running`，步与调用行只到已刷写的；看门狗收回租约时 `closeInterrupted(runId)` 把它收成 `interrupted`（场景 D 的虚线分支）。记录写失败（库不可用）——该步丢失，`recordsLost + 1`，warn 一条，循环照常。

### 场景 C：服务商用量的提取

对应 spec §5.3。

```mermaid
sequenceDiagram
    autonumber
    participant RL as ReactLoop
    participant LLM as LlmProvider
    participant UP as 服务商
    participant SG as signals
    participant RR as UsageRecorder
    participant PG as PostgreSQL

    RL->>LLM: chat(model, data, signal)
    LLM->>UP: POST /chat/completions（stream: true，stream_options.include_usage）
    UP-->>LLM: chunk…（最后一个带 usage）
    LLM->>LLM: usage = chunk.usage ?? null，估算 estimateTokens(messages) / estimateTokens(content)
    LLM-->>RL: { content, responseId }
    LLM-)SG: emit('llm.call', record)
    SG-)RR: 监听：TraceContext 取 runId / stepSeq / toolCallId
    RR->>PG: INSERT run_model_calls，累计 run_records 的用量
```

**要点**：`chat` / `chatContent` / `embed` / `tts` / `stt` 五个方法都在结束时发一条 `llm.call`（成功与失败都发）；`chatContent` 读 `response.usage`；`embed` 没有用量（本地 BGE 服务不报），估算文本 token，`units.texts` 记条数；`tts` / `stt` 的 `usageSource = 'none'`，`units` 记字符或秒。`chat` 的 `attempts` 来自 `withStreamRetry` 的重发次数。

**异常**：`stream_options` 不被支持——400 且消息含 `stream_options`，进程内把该模型记进 `Set`、立刻去掉参数重发一次，`logger.warn` 提示去 `providers.json` 标 `streamUsage: false`；该次调用照常记行（`attempts` 不含这次回退）。服务商回了 usage 但字段不全（没有 `cached_tokens`）——对应列 NULL，不猜。

### 场景 D：终态收尾——记录先完整，作业再终态

对应 spec §5.1「进入终态后记录即完整」。

```mermaid
sequenceDiagram
    autonumber
    participant JR as JobRunner
    participant EXE as AgentRunExecutor
    participant RR as RunRecorder
    participant PG as PostgreSQL
    participant CS as ConversationService

    EXE-->>JR: yield final / cancelled / error（终态事件）
    JR->>JR: 由终态事件推导 outcome
    JR->>EXE: next()
    EXE->>RR: finalize(runId, outcome)：刷写缓冲
    RR->>PG: UPDATE run_records SET status / endedAt / 用量合计 … WHERE id = ? AND status = 'running'
    RR->>PG: 剩余的步 / 调用行 INSERT
    RR-->>EXE: 完成（或超时 flushTimeoutMs → incomplete）
    EXE-->>JR: 生成器返回
    JR->>CS: finalizeTurn({ job, status, errorCode, ttftMs, … })
    rect rgba(128, 128, 128, 0.15)
        CS->>PG: UPDATE jobs … WHERE status = 'running'
        CS->>PG: INSERT conversation_events(turn_ended)
        CS->>PG: COMMIT
    end
```

**要点**：拉模型保证了顺序——运行器拿到终态事件后再 `next()`，生成器才走到 `finally`，刷写是 await 的，所以 `finalizeTurn` 一定在刷写之后。刷写超时就放弃剩余行、`incomplete = true`，作业照常终态。终态之后运行器发出的 `conversation_usage` 帧带 `runUsage`（`usageFrame` 按 `rootJobId` 汇总），终端据此显示本轮用量——记录此时已完整，数就对得上。子运行各自刷写；父的 `finalize` 不等子的（子在 `mergeGenerators` 里已被拉到结束）。`endErrorCode` 来自 `classifyError`，`interrupted` 的判定与运行器一致（`INFRA_ERROR_CODES`）。

**异常**：外部取消（`JobControl.cancel` 经执行器）——终态事件由执行器补发，`finally` 照样刷写，`cancelSource = user`；子运行因父取消而终止——`cancelSource = parent`；进程死亡——见场景 B 的异常，看门狗在 `recordTerminal` 之后调 `closeInterrupted`。回退（rewind）删作业——`deleteForRewind` 同一事务外按 `rootJobId` 删记录。

### 场景 E：读接口的一条查询

```mermaid
sequenceDiagram
    autonumber
    participant A as 调用方（agent / 负责人）
    participant OC as ObservabilityController
    participant OS as ObservabilityService
    participant PG as PostgreSQL
    participant LF as LogFileReader

    A->>OC: GET /api/observability/runs/:runId（cookie 会话）
    OC->>OS: getRun(runId, userId)
    OS->>PG: SELECT run_records WHERE id = ? AND userId = ?
    alt 不是本人的或不存在
        OS-->>OC: null → 404
    else 命中
        OS->>PG: run_steps / run_model_calls / run_tool_calls / run_compactions / 子运行摘要
        OS-->>OC: 记录
    end
    OC-->>A: 200 JSON（X-Request-Id 头是调用方自己的 traceId）
    A->>OC: GET /api/observability/logs（traceId，可带时间窗与 runId）
    OC->>OS: queryLogs(traceId, 窗口, runId, limit)
    OS->>LF: 按小时选 logs/langvis-YYYY-MM-DD-HH.log（含 .gz）
    LF-->>OS: 命中条目（上限内）
    OS-->>OC: entries / scannedFiles / truncated
    OC-->>A: 200 JSON
```

**要点**：所有按会话或运行寻址的查询都带 `userId`，命中为空就是 404，与现有会话接口同一规则。`stats` 的七个指标各一条 SQL（§4 Q1–Q5、Q8 与 `outcomes` 的按状态分组），分组维度白名单校验，超过 500 组回 400。健康快照读 `obs:instance:*` 全部键 + 近 24 小时的三条聚合（终态、上游错误按码、排队等待）。日志条目的归属：无会话归属的条目只对本人会话相关的 trace 开放——以 `request_traces` 或 `run_records` 里该 traceId 的 `userId` 为准，查不到归属的 traceId 回空。

**异常**：Redis 不可用——健康快照只剩当前实例，`redis.ok = false`；日志文件缺失或损坏——跳过该文件，`scannedFiles` 如实计数。

### 场景 F：失败节点必有日志

对应 spec §5.5「不漏」。持有错误对象的现场调 `recordErr`；记录器只做核对与兜底——它拿不到堆栈，所以不该由它主记。

```mermaid
sequenceDiagram
    autonumber
    participant TC as ToolCall.execute
    participant RE as recordErr
    participant LOG as Logger（文件 JSON）
    participant RR as RunRecorder
    participant PG as PostgreSQL

    TC->>RE: recordErr('tool', err, { callId, tool, code, category }, { level })
    RE->>RE: normalizeErr：name / message / code / status / details / 截到 20 行的栈
    RE->>LOG: error 或 warn（按类别：执行失败、超时 error；参数不合法、被拒、取消 warn）
    RE-)RR: signals log.failure { scope: tool, runId（TraceContext）, callId }
    RR->>RR: toolLogged.add(callId)
    TC-->>RR: tool_error 事件
    RR->>PG: run_tool_calls（status failed, failureCategory）
    Note over RR: 兜底：tool_error 到达时 callId 没登记过 → 记录器自己 recordErr（backfill: true）
    Note over RR: 终态同理：failed / interrupted 且 run / job 层没登记过 → 补一条（failed error，interrupted warn）
```

**要点**：登记按节点——工具按 `callId`，其余按层（`run` / `job` / `parse`）；`job` 层的登记（看门狗收回、运行器崩溃）算作该运行已有日志。完成、`guard_answered`、用户取消不是失败节点，不补。兜底的错误、看门狗收回的事件原话、解析失败（我们自己抛的）都不带栈（`stripStack`，栈只会指向记录器 / 解析器）；`recordErr` 自己绝不抛，写成才登记——没写成就不发信号，记录器据实兜底。看门狗收回不是失败，文案用 `message` 覆盖写成「Job … reclaimed → …」。

**异常**：观测开关关着——记录器没有状态、不登记也不兜底；现场（工具、执行器、模型调用）照常记，日志不因开关而少。

## 6. 异步与定时任务

| 任务           | 触发                              | 幂等键                                                  | 失败                                                                                                     | 重叠                         |
| -------------- | --------------------------------- | ------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- | ---------------------------- |
| 记录写入       | 步结束、调用结束、终态            | 步 UNIQUE(runId, seq)；其余按 id                        | 吞错，`recordsLost`，不重试（记录允许丢，运行不允许停）；刷写超时计 `flushTimeouts`、链尾补 `incomplete` | 每运行一条串行写链，不并发   |
| 请求链路落库   | `res.on('close')`                 | `request_traces` 主键 traceId，`ON CONFLICT DO NOTHING` | 吞错 + warn                                                                                              | 无                           |
| 进程采样发布   | `setInterval` 每 10 s             | Redis 键 `obs:instance:<INSTANCE_ID>`，TTL 30 s         | 吞错；Redis 挂了就没人看到该实例                                                                         | `.unref()`，单实例单表       |
| 看门狗收尾记录 | `JobWatchdog.tick` 每 5 s（既有） | `UPDATE … WHERE status = 'running'`                     | 吞错；下次 tick 不再命中（作业已终态）——记录可能停在 running，健康快照的 `runningOrphans` 暴露它         | 与执行器刷写竞争，谁先写谁算 |

`runningOrphans`：`run_records` 里 `status = 'running'` 且 `startedAt` 早于 1 小时的行数，进健康快照的 `observability` 段——这是「记录允许丢」唯一会留下的痕迹。

## 7. 非功能性设计

**性能与容量**（spec §6 开销 ≤ 5%）：每次运行多出的工作是——步结束一次 INSERT（含该步的调用行）、每个模型调用一次 INSERT、终态一次 UPDATE 加剩余 INSERT。全部在业务事务之外、串行、不阻塞事件循环；按一周 ~500 次运行估，`run_steps` 数千行、`run_tool_calls` 数千行、`run_model_calls` 数千行，每张表一年在十万行量级，聚合查询走 §4 的索引。验证：场景 B 的 `otherMs` 就是观测自身的开销上限——它该接近 0；健康快照的 `observability.lastFlushMs` 是终态刷写的耗时。

**一致性与并发**

- **事务边界**：记录的 INSERT / UPDATE 各自独立，不进 `eventRepo.append`、`finalizeTurn` 的任何事务；运行器在同一异步链上先 await 落库再报 `io`，所以 persist 的时长是真实的。
- **跨服务链路**：无——全部在一个库；Redis 只承载进程快照（允许丢）。
- **并发控制**：一个运行只有一个写者（持有租约的实例里的 recorder）；终态与看门狗收回都是 `WHERE status = 'running'` 的守卫 UPDATE；子运行各写各的行；`rootJobId` 在父记录建好后由 `parentRunId` 查一次得到，子运行总是晚于父记录存在。
- **读写**：读接口读主库（单库）；在途的运行能读到已刷写的步，终态后不变——`finalize` 之后没有任何写路径会再碰该运行（`closeInterrupted` 的守卫 UPDATE 影响 0 行）。

**可用性与降级**：库不可用——记录丢、计数、运行照常；刷写超时——`incomplete`，作业照常终态；Redis 不可用——健康快照只剩本实例；日志目录不可写——winston 自己的事，记录不受影响。没有外部后端，没有导出。全局开关（决策 13）关掉时新运行不记录、不计用量、不抓慢查询、不落链路；追踪标识与日志照常，在途运行按开始时的状态跑完。

**安全**：读接口与会话同权限（`userId` 过滤 + 404 同响应）；记录里有模型原话与工具参数，权限与对话记录相同、级联删除相同；日志脱敏：prod 请求头白名单、dev 全量便于调试，两边都按名字剔除像凭据的头（cookie / authorization / token / api key / session …）——日志文件经读接口对 agent 可见，令牌不能进去；慢查询摘要去掉字面量，参数值不进记录；`params` 快照不含任何密钥（配置里本来就没有）。

**兼容**：`X-Request-Id` 头不变；`jobs.tokens` 删除无读者；老 `.env` 里的 `OTEL_*` 变成无人读的键，`§10` 清掉；`conversation_usage` 帧加一个可选字段 `runUsage`（additive），老 CLI 忽略它；滚动发布时新旧实例并存，旧实例不写记录——那一小段的运行在列表里缺席，可接受。

## 8. 可观测性与运维

**开关与配置**——`observability-policy.ts`，集中声明、带默认值，环境变量覆盖只有第一项：

| 配置                                                                | 默认           | 说明                                                                  |
| ------------------------------------------------------------------- | -------------- | --------------------------------------------------------------------- |
| 全局开关（设置 `observabilityEnabled`）                             | 开             | 关掉后新运行不记录、不计用量、不抓慢查询、不落链路；热生效，见决策 13 |
| `slowQueryMs`（`LANGVIS_SLOW_QUERY_MS`）                            | 200            | 超过即记；0 关闭                                                      |
| `slowQueriesPerStep` / `slowQuerySqlMaxChars`                       | 10 / 200       |                                                                       |
| `rawTextMaxChars`                                                   | 65536          | 解析失败原文的截断                                                    |
| `errorStackMaxLines`                                                | 20             | 失败日志里保留的堆栈行数，其余只报条数                                |
| `flushTimeoutMs`                                                    | 2000           | 终态刷写上限                                                          |
| `samplerIntervalMs` / `instanceTtlSeconds`                          | 10000 / 30     | 进程快照发布与过期                                                    |
| `eventLoopResolutionMs`                                             | 20             | `monitorEventLoopDelay` 的采样间隔                                    |
| `httpRoutesMax`                                                     | 200            | HTTP 计数的路由模板上限（按次数淘汰）                                 |
| `logQueryMaxFiles` / `logQueryMaxEntries` / `logQueryMaxWindowDays` | 168 / 1000 / 7 | 日志条目查询的上限                                                    |
| `statsMaxGroups` / `statsDefaultDays` / `tracesDefaultHours`        | 500 / 7 / 24   |                                                                       |

**日志**：失败只经一个入口 `recordErr(scope, err, meta, { level })`（`src/server/utils/record-err.ts`，场景 F）——错误归一化为 `ErrRecord`（name / message / code / status / 服务商错误体 `details` / 截到 `errorStackMaxLines` 行的栈 / cause），节点键（`callId` / `jobId` / `stepSeq`）与它并列，追踪标识由日志自动带。级别规则：执行失败、超时、运行失败、请求 500 记 error；参数不合法、被拒、取消、解析失败、看门狗收回记 warn。它同时发 `log.failure`，记录器据此核对「每个失败节点都有日志」并在终态兜底补记。日志目录 `LANGVIS_LOG_DIR`（缺省 `logs/`），文件 transport 与日志条目查询读同一个值。删掉 `ToolLatencyTracker` 的耗时日志（时长只在记录里）。

**指标**：没有导出。健康看 `GET /api/observability/health`：`observability.recordsLost`（该为 0）、`flushTimeouts`（刷写超时次数，持续 > 0 就是库在拖作业终态）、`lastFlushMs`、`runningOrphans`、近 24 小时的 `upstreamErrors`；慢看 `stats?metric=stepPhases`——`persist` / `push` / `other` 三列升高就是观测自身或数据库在拖。

## 9. 测试范围

- **已覆盖**：`tests/e2e/observability.api.test.ts`（真 PG + Redis + 假上游 + `LANGVIS_LOG_DIR` 临时目录，7 例）——一轮对话后记录完整（九段之和等于步长、`otherMs ≥ 0`、模型调用与工具调用行）、链路按轮次列出、`stepPhases` / `toolFailures` / `outcomes` 各一例、维度不适用回 400、健康快照含本实例且 `recordsLost = 0`；别人的运行与链路 404、日志回空；开关关掉后新运行无记录、已有的可读、健康快照显示开关状态；工具失败的日志条目按 `callId` 对上记录行（带截断的栈、非兜底）、同一 traceId 下有访问日志、日志文件每行都是 JSON 且不含会话 cookie；子运行挂父（`parentRunId` / `rootJobId` / `jobId = null`、详情的 `children`），父被用户取消 → 父 `cancelled / user`、子 `cancelled / parent`，rewind 后父子记录一起删；服务商回报 usage（`source = provider`，缓存命中计入）→ 服务商改成不认 `stream_options`（首请求 400、同一次调用去掉它重发、之后不再带、退回估算、warn 日志）；小窗口模型越过阈值那一轮有压缩行并连到 `kind = compaction` 的模型调用。`tests/multi/job-spine.test.ts`——健康快照两实例；用户取消 → `cancelled / user`；持有者 kill -9 → 幸存实例看门狗收尾 `interrupted / watchdog / incomplete`，追踪标识仍是创建它的请求；重试是新请求、新作业、新运行，挂在重试请求的 traceId 下，`GET /traces?turnId=` 列出两条。单测：`tests/server/utils/record-err.test.ts`（归一化、级别、信号）、`trace-context.test.ts`（`bindRun` 内外各自的 runId、交替推进、return 路径、`forkTraceStore` 不改写父）、`tests/server/modules/observability/application/run-recorder.test.ts`（兜底与不重复、开关关着只留现场日志、取消来源含关停、慢查询入步上限 10、工具行字段、压缩行、子运行挂父与删根、写失败计数、刷写超时标 incomplete）、`usage-recorder.test.ts`（运行外的向量化直接写、开关关着不写、工具内的压缩记成 metadata 并累计到运行）、`log-file.reader.test.ts`（按 traceId / runId / level 过滤、截断）、`slow-query.logger.test.ts`（脱敏含 `''` 转义、截断、0 关闭）、`llm.provider.test.ts`（`finish_reason` 之后的 usage 块被读到、400 回退、注册表关掉、流失败发 error）、`requestId.test.ts`（dev 按名字剔除凭据头）。
- **仍须补**：§5.1——删会话级联删记录（迁移里的 `ON DELETE CASCADE`，未起用例）；§5.2——真实多实例下的 `bindRun`（单测覆盖了不变量，multi 用例没有派生子 agent）。
- **不测与原因**：percentile 的数值正确性（Postgres 内置）；`.gz` 读取（zlib 行为）；`generateId` 唯一性。

## 10. 上线准备

| 事项             | 负责人   | 完成标准                                                                                                                                                    |
| ---------------- | -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 建表 / 改表      | EverSeen | 迁移 `1788134400013`–`…015` 在开发库跑通，`make sql` 看到六张表、`jobs.traceId`、`conversations.source`、`settings.observabilityEnabled`                    |
| 生产环境变量     | EverSeen | 生产 `.env` 删掉 `OTEL_*`，启动日志不再有 tracing 相关行                                                                                                    |
| 停用 OpenObserve | EverSeen | 进程 / 容器停止，5080 无监听，资源释放                                                                                                                      |
| 发布             | EverSeen | `make deploy` 后 `GET /api/observability/health` 返回当前实例的快照                                                                                         |
| 验收             | EverSeen | 跑一轮含工具调用与一次压缩的对话，`GET /api/observability/runs/<jobId>`：九段之和等于步长、用量有 `provider` 值、`GET /traces?turnId=` 列出创建与流连接两条 |

| CLI 发布 | EverSeen | 已发：`langvis-cli` `46c9416dd`（`langvis/main`）；完成标准：一次对话结束终端显示的数与 `GET /api/observability/runs/<jobId>` 的 `usage` 一致 |

无需知会其他人——目前只有负责人一人使用。

## 11. 迁移、灰度与回滚

**迁移顺序**（单次发布；没有新旧并存——新表没有旧读者，旧管道没有接收方）

1. 发布：迁移建表 + 拆除 OpenTelemetry + 读接口 — 完成标准：§10 的「发布」与「验收」两行。
2. 观察一周：`stats?metric=stepPhases` 看 `persist` / `push` / `other` 的占比，`run_steps.slowQueries` 看慢查询条数 — 完成标准：按数据决定是否调 `slowQueryMs` 与 `flushTimeoutMs` 的默认值，写回 `observability-policy.ts`。
3. 校准：用真实分布重定作业时限与守卫阈值的默认值（jobs 基线留的问题）— 完成标准：另立变更，默认值附数据依据。

**开关与灰度**：全局开关在用户设置里，默认开、热生效，不用重启；追踪标识始终分配；慢查询捕获可用 `LANGVIS_SLOW_QUERY_MS=0` 单独关。

**回滚**

- **触发**：作业终态被刷写拖慢（`lastFlushMs` 的 p95 持续 > 1 s）；或迁移在预发失败。
- **步骤**：回退代码版本即可——新表与新列留在库里无害，`request_traces` 没人写也没人读。
- **数据**：不可逆的两项——`jobs.tokens` 已删（永远为 NULL，无读者）；OpenTelemetry 代码已拆（`OTEL_*` 加回也没人读）。记录表里的数据回滚后仍在，下次上线接着用。

## 12. 风险与待确认

- **技术风险**：`stream_options` 的兼容性只对本地 vLLM 与假上游验证过，其他服务商首次接入时看 warn；主循环的标记改了 react-loop 的不变量，归档时要对账它的技术方案；日志条目查询是线性扫描，7 天窗口在 20 MB × 168 个文件的上限下可能到秒级——`truncated` 如实返回，收窄窗口是调用方的责任；聚合 SQL 用了 Postgres 的 `percentile_cont` 与 `FILTER`，单机模式换嵌入式数据库后不可用——届时要么在 JS 里算分位，要么靠全局开关关掉观测；记录表与业务表同库（决策 14），上量后是库的负担。
- **测试夹具**：`tests/e2e/jobs.flow.test.ts` 的「上游断流」用例曾间歇失败——根因不是假上游的 `CUT_SETTLE_MS`，而是前面的「取消」用例在作业刚认领时就取消，LLM 请求还没发出，它的 turn 留在队列里，断流用例拿到的是别人的 hold（已完成 8 秒后）。现在取消 / 回退类用例先等 `waitUpstreamReceived` 再动手；`CUT_SETTLE_MS` 留 150 作余量。另：PG 经 ssh 隧道，长空闲连接会被掐（`Connection terminated due to connection timeout`），整套连跑偶发——环境问题，与代码无关。
- **依赖他人**：无——CLI 的本轮用量行在 `langvis-cli` 仓库（`46c9416dd`），但属于本需求，方案见 [tech.frontend.md](tech.frontend.md)。

| 问题                          | 影响                                                              | 负责人   | 状态                                                        |
| ----------------------------- | ----------------------------------------------------------------- | -------- | ----------------------------------------------------------- |
| 记录表何时拆到独立库或 schema | 批量归档 / 自编码实验上量，或单机模式落地前，日志类表会拖累业务库 | EverSeen | 待办：触发条件到了再拆，入口只有 `run-record.repository.ts` |
