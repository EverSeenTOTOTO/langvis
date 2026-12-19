# 时序图

主要业务链路上的时序关系。主体是用户、模型服务商、应用里的类/文件。
每条链路按阶段或功能点拆成几张小图，一张图只讲一件事。
图用 Mermaid 写，GitHub 和 1dev 的文件视图都能直接渲染。

## 链路与阶段

每条链路一个文件，文件里按阶段或功能点分图。入口是该链路最先被调到的地方。

- **[冷启动对话](cold-start.md)**，入口 `initializeLangvis`、`POST /api/chat/start`

  [登录校验](cold-start.md#1-登录校验) → [绑定会话](cold-start.md#2-绑定会话) → [历史回放](cold-start.md#3-历史回放) →
  [挂流](cold-start.md#4-挂流) → [发送](cold-start.md#5-发送) → [认领与启动](cold-start.md#6-认领与启动) →
  [流式回答](cold-start.md#7-流式回答) → [落库与收尾](cold-start.md#8-落库与收尾)

- **[重连对话](reconnect.md)**，入口 `GET /api/chat/activate`

  [重连握手](reconnect.md#1-重连握手) → [游标有效：从断点续传](reconnect.md#2-游标有效从断点续传) →
  [游标失效与重画](reconnect.md#3-游标失效与重画) → [刚结束的作业](reconnect.md#4-刚结束的作业) →
  [空闲回收与轮询](reconnect.md#5-空闲回收与轮询)

- **[取消](cancel.md)**，入口 `POST /api/chat/cancel`

  [取消请求落库](cancel.md#1-取消请求落库) → [通知持有者并中止](cancel.md#2-通知持有者并中止) →
  [持有者已死：看门狗收敛](cancel.md#3-持有者已死看门狗收敛) → [收尾](cancel.md#4-收尾)

- **[工具执行](tool-execution.md)**，入口 `ToolCall.execute`

  [解析与守卫](tool-execution.md#1-解析与守卫) → [执行](tool-execution.md#2-执行) → [产出限流](tool-execution.md#3-产出限流) →
  [结果回灌](tool-execution.md#4-结果回灌) → [一批调用的调度](tool-execution.md#5-一批调用的调度)

- **[等待用户输入](human-input.md)**，入口 `AuthorizationProvider.ensureApproved`

  [授权门：问不问人](human-input.md#1-授权门问不问人) → [提交：送到目标 run](human-input.md#2-提交送到目标-run) →
  [作答之后：放行还是拒绝](human-input.md#3-作答之后放行还是拒绝) → [子 agent 越级上报](human-input.md#4-子-agent-越级上报)

- **[触发压缩](compaction.md)**，全盘压缩一次，入口 `RunContextProjector.project`

  [阈值判定与选切点](compaction.md#1-阈值判定与选切点) → [归档与快照](compaction.md#2-归档与快照) →
  [追加 summary 行](compaction.md#3-追加-summary-行) → [重投影与继续](compaction.md#4-重投影与继续)

## 画图约定

每条箭头都得是现实中走得通的调用或消息，不为了省事画一条走不通的线。

- **外部方只能触达边界。** CLI 的请求先到控制器，控制器做归属校验，然后才调应用服务。
  图里不会有「CLI 直接调应用类」的箭头。认证由全局 `AuthGuard` 统一完成，不是某张图的主题时一句话带过，不画它和 `AuthPort` 的交互。
  唯一的例外是 SSE：`activate` 的请求进了控制器之后，响应对象交给流端点，之后的帧由流端点直接写回。
- **实线是调用与返回**（`->>` / `-->>`），**开放箭头是异步的**（`-)`）：事件产出或通知。箭头指向接收方，
  走哪条通道写在标签里。「经会话通道」是 `JobChannels`（单实例是内存实现，多实例是 Redis 发布订阅）。
- **运行器驱动引擎，是拉不是推。** 引擎（`AgentRunExecutor`）是一个事件流：`launch` 只换回生成器，`JobRunner` 用
  `for await` 不停地拉，引擎被拉到才执行到下一个产出点。图里「拉取下一个事件 → 吐出事件」是一对请求与返回；
  图里只要画了运行器处理某个事件（写库、写作业流），处理完就得有一条「拉取下一个事件」接回引擎，否则控制流是断的；
  只把事件箭头当去向说明、没画运行器怎么处理的图，这一往返省略。
  标着「经 AgentRunExecutor 透传」的虚线箭头，意思是这个事件会出现在流里被运行器拉走，不是回调。
- **事件到终端要过三跳。** 引擎里产出的事件（主循环、守卫、工具）先到 `JobRunner`，
  由它决定落库还是写作业流；挂着的 SSE 连接从作业流阻塞读；帧才到 CLI。图里的简写：
  - 标着「→ 作业流 → SSE → CLI」的 `JobRunner`：它是事件的真正消费者，后面两跳写在了名字里。
  - 「经 AgentRunExecutor 透传」：执行器对事件只做转手（`run.append`），不另画一列。
- **服务层内部不逐层展开。** 控制器 → 应用服务 → 仓储 → Postgres，图里画成「服务 → Postgres」一条线，
  仓储这一跳并进去。

## 事件的去向

引擎产出的事件分两类，运行器是分岔口。

| 事件                                                                                                                               | Postgres                              | 作业流（Redis Stream） |
| ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- | ---------------------- |
| `round` / `observation` / `resource` / `compact`：落库工件                                                                         | 写 `conversation_events`              | 不进                   |
| `start`、`tool_call`、`tool_progress`、`tool_result`、`text_chunk`、`thought`、`context_compacted`、`loop_usage`、`upstream_retry` | 不写                                  | 进                     |
| 终态：`final` / `cancelled` / `error` / `interrupted`                                                                              | 先由一个事务写 `jobs` 与 `turn_ended` | 进，而且是最后一条     |

## 参与者对照

| 图里的名字                  | 代码位置                                                                                                                                            |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 用户 / CLI                  | `langvis-cli`：`packages/cli/src/core/auth.ts`、`packages/cli/src/gemini.tsx`                                                                       |
| LangvisClient               | `langvis-cli`：`packages/core-shell/src/langvis/{client,messages}.ts`                                                                               |
| LangvisSSE · useAgentStream | `langvis-cli`：`packages/core-shell/src/langvis/{sse,agent-protocol}.ts`                                                                            |
| better-auth                 | `/api/auth/*` 的原生 handler，经 `AuthPort`（`src/server/modules/user/domain/port/auth.port.ts`）调用；全局认证在 `src/server/guards/auth.guard.ts` |
| JobController               | `src/server/modules/job/job.controller.ts`                                                                                                          |
| HumanInputController        | `src/server/modules/job/human-input.controller.ts`                                                                                                  |
| ConversationController      | `src/server/modules/conversation/conversation.controller.ts`                                                                                        |
| ConversationService         | `src/server/modules/conversation/application/service/conversation.service.ts`                                                                       |
| JobScheduler                | `src/server/modules/job/application/job-scheduler.ts`                                                                                               |
| JobRunner                   | `src/server/modules/job/application/job-runner.ts`                                                                                                  |
| JobStreamer                 | `src/server/modules/job/application/job-streamer.ts`                                                                                                |
| 作业流                      | `JobStreamStore`（Redis Stream，`job:{id}:events`），`src/server/modules/job/domain/port/job-stream.port.ts`                                        |
| 会话通道                    | `JobChannels`（通知与控制消息），`src/server/modules/job/domain/port/job-channels.port.ts`                                                          |
| JobControl / JobWatchdog    | `src/server/modules/job/application/{job-control,job-watchdog}.ts`                                                                                  |
| AgentRunExecutor            | `src/server/modules/agent/application/service/agent-run-executor.ts`                                                                                |
| AgentRun                    | `src/server/modules/agent/domain/model/agent-run.entity.ts`                                                                                         |
| ReactLoop                   | `src/server/modules/agent/application/service/react-loop.ts`                                                                                        |
| LoopGuards（守卫）          | `src/server/modules/agent/domain/model/hook.ts`、`application/hooks/`                                                                               |
| RunContextProjector         | `src/server/modules/agent/application/service/run-context-projector.ts`                                                                             |
| view.ts                     | `src/server/shared/context/view.ts`（`projectContext`）                                                                                             |
| 气泡投影                    | `src/server/shared/context/assembler.ts`（`projectBubbles`、`projectTurns`）                                                                        |
| 压缩                        | `src/server/shared/compaction/{compactor,summary,ledger}.ts`                                                                                        |
| ToolCall                    | `src/server/modules/agent/domain/model/tool-call.entity.ts`                                                                                         |
| ToolOutputPipeline          | `src/server/modules/agent/domain/model/tool-output-pipeline.ts`                                                                                     |
| AuthorizationProvider       | `src/server/modules/agent/infrastructure/authorization.provider.ts`                                                                                 |
| 落盘 / 归档                 | `CachePort.offload`，桩与指引在 `domain/offload/offload-stub.ts`                                                                                    |
| 模型服务商                  | `LlmProvider` 背后的 OpenAI 兼容上游（`src/server/infrastructure/llm/`）                                                                            |

## 几个贯穿各图的事实

- 事实源是 Postgres 的两张表：`jobs`（作业状态）和 `conversation_events`（事件日志）。
  作业流只是作业的可续传视图，终态后 24 小时过期。
- 客户端处理过的最后一条事件的 `seq` 是续传游标。
- 作业靠租约心跳持有：运行器每 3 秒续租到 10 秒后，看门狗每 5 秒清扫过期租约。
- 终态只能从 `running` 写一次：运行器、取消、看门狗三方谁先写成谁算，另一方什么都不做。
- 按会话或作业寻址的接口都校验归属：不是本人的与不存在回同一个响应。
- 会话 cookie 一个请求只查一次库：请求上下文中间件装配时查并记住，AuthGuard 和控制器都命中这份结果。

规则与不变量全文见 [job-spine.md](../job-spine.md)、[context-compaction.md](../context-compaction.md)、
[tools-and-skills.md](../tools-and-skills.md)。
