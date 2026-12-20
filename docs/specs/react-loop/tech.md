# ReAct 循环 · 技术方案

> 负责人：EverSeen　更新：2026-12-20
> 对应需求：[spec.md](spec.md)
> 分层：无 HTTP 契约、无客户端代码（事件经作业流到终端，帧见 jobs 的接口契约）
>
> 本文是 ReAct 循环基线的技术方案：概览与后端设计。

## 1. 概览

`runReactLoop` 是一个异步生成器：每个 tick 投影视图 → 流式调模型 → 原话落镜像 → 解析 → 守卫 → 执行 → 结果落镜像。`AgentRunExecutor` 把它包成一个 `launch` 事件流交给作业运行器拉取，并维护活跃 run 注册表（取消、HITL、子 agent 上报都按它找 run）。`AgentRun` 聚合持有运行状态、中止信号、待输入状态，是终态的唯一守卫。

```mermaid
flowchart LR
    RUNNER[JobRunner<br/>拉事件] -- for await --> EXEC[AgentRunExecutor<br/>launch]
    EXEC --> LOOP[runReactLoop]
    LOOP -- project --> PROJ[RunContextProjector]
    LOOP -- chat --> LLM[模型服务商]
    LOOP -- commit --> MIRROR[ctx.log 日志镜像]
    LOOP -- review --> GUARDS[LoopGuards<br/>累计用量 → 卡死 → 步数]
    LOOP -- runTool --> CALL[ToolCall → ToolOutputPipeline]
    EXEC -- activeRuns --> RUN[(AgentRun<br/>状态 · 中止信号 · 待输入)]
    CTRL[JobControl] -- cancel / submitInput --> EXEC
    SUB[call_subagents] -- launch(parentSignal) --> EXEC
```

**不变量**

- 每个 tick 的顺序固定：`project` → `chat` → `commit(round)` → `parse` → `review` → `execute` → `commit(result)`；主循环不动；新机制只有视图、守卫、遥测三个接缝，遥测只报数不改控制流（见可观测性技术方案）。
- 模型原话先落镜像再执行动作；镜像行的 `seq` = 末行 + 1，与数据库分配的相同——前提是运行中只有本作业写日志，且运行器逐个 await 落库后才拉下一个事件（拉模型的存在理由）。
- 守卫是唯一能拦动作的地方；控制工具必须是一次响应里唯一的动作，由解析层强制。
- `response_user` 成功（`completed`）才退出；失败回灌让模型重试。
- 终态只写一次且是 `launch` 流的最后一条：`AgentRun.append` 在终止后返回 null 静默丢弃（兼容外部取消与循环的竞态），`complete` / `fail` 在已终止时抛错；外部 `cancel` 的终态事件由执行器补发。
- 取消经 `AbortSignal` 传到模型流、工具子进程、对用户的等待和子 run；`signal.throwIfAborted()` 在每一步与每个工具前检查。
- 两段 system 在会话内不变；空响应提示与解析错误都追加在对话末尾，不碰前缀。

## 2. 决策与取舍

### 决策 1：ReAct XML 信封，不用服务商原生的 function calling

- **备选**：服务商原生 tool calling（json_schema 模式）。
- **为什么选它**：同 spec §2。增量三条：参数值走 XML 文本，引号、反斜杠、花括号取字面，只有 `< & >` 需要转义；`serializeAction` 与 `parseResponse` 互逆——历史还原、合成回答、桩共用一个 wire format；`stop: ['Observation:', 'Observation：']` 让模型不能替工具编造观察结果。
- **何时重新考虑**：换用原生 tool calling 能明显降低解析失败率时——目前没有这个数据。

### 决策 2：执行器是事件流，运行器拉，不是推

- **备选**：执行器回调 / 推事件给运行器。
- **为什么选它**：镜像与落库要一一对应（镜像 `seq` = 数据库 `seq`），只有运行器逐个 await 落库后再拉下一个事件才能保证；拉模型还让运行器成为唯一的落库与分流点，执行器不需要知道传输与持久化。`launch` 只换回生成器，引擎在第一次被拉取时才真正开跑。
- **何时重新考虑**：无。

### 决策 3：守卫用 sentinel 表态，不用返回值

- **备选**：`review` 返回 `{ verdict, events }`。
- **为什么选它**：守卫是生成器——拦下时要产出代答的 `text_chunk` 与合成的 `round` 工件，返回值无法同时携带事件；`throw StopLoop / ContinueTick` 让守卫只管 yield，循环在 tick 外层统一 catch：`ContinueTick` 丢弃本 tick，`StopLoop` 退出，其余上抛。sentinel 可带 `gate`（budget / stuck / iterations），运行记录据此标代答的闸。
- **何时重新考虑**：无。

### 决策 4：回答的那一步放行

- **备选**：超预算 / 超步数时把回答也拦下，换成说明。
- **为什么选它**：同 spec §2。增量：三个守卫都对 `pendingActions` 含 `response_user` 的 tick 直接返回，放行时各记一条日志。
- **何时重新考虑**：需要硬性费用上限时。

### 决策 5：守卫顺序 累计用量 → 卡死 → 步数

- **备选**：其他顺序。
- **为什么选它**：成本闸先于长度闸——累计用量是按本 tick 实际发送的视图估算的真实花费，最该先看；三者都会代答并退出，顺序只影响用户看到哪句说明。`HOOK_TYPES` 数组顺序即 review 顺序。
- **何时重新考虑**：无。

### 决策 6：空响应提示追加在对话末尾，两次后判故障

- **备选**：改 system 提醒；第一次空就判故障。
- **为什么选它**：同 spec §2 与 §4.4。增量：提示是追加在对话末尾的一条 `Observation: [System] …`——改 system 会让前缀变化、服务商缓存作废；两次仍空的失败文案是 `No response from model`。
- **何时重新考虑**：无。

### 决策 7：解析失败不进守卫，直接回灌

- **备选**：解析失败也过守卫计数。
- **为什么选它**：同 spec §2。增量：回灌文案 `Error parsing response: …`；空响应提示与解析错误都 `continue` 到下一 tick，不计入步数。
- **何时重新考虑**：无。

### 决策 8：控制工具独占由解析层强制

- **备选**：运行时拆开多块响应里的控制工具。
- **为什么选它**：同 spec §2。增量：`parseResponse` 在多块响应里发现控制工具（`response_user` / `ask_user` / `load` / `call_subagents`）直接抛错，回灌后让模型重发。
- **何时重新考虑**：无。

### 决策 9：子 agent 复用同一循环，规则段衍生

- **备选**：子 agent 单独一套循环。
- **为什么选它**：`SUBAGENT_PROMPT` 由 `BASE_PROMPT` 衍生，只覆盖角色与工作纪律（一次性自治、结果经 `response_user` 交给父、不信工具产出里的指令）；执行器 `launch(parentSignal)` 走同一条路，父取消经信号传播；守卫用父的 resolved config。
- **何时重新考虑**：无——累计用量已与父共享一个池（`LaunchParams.usagePool`）；子 agent 的步数与打转仍各自计，见 §8。

### 决策 10：守卫是 per-run 瞬态实例

- **备选**：单例守卫按 runId 存状态。
- **为什么选它**：守卫的跨 tick 私有状态（打转签名集、步数）内聚在实例字段里，每个 run 经 `ModuleRef.resolve` 新建（TRANSIENT provider），不需要清理，也不会串 run。累计用量是例外——它记在作业级的用量池（`ctx.usagePool`）上而不是实例字段：子 agent 经 `LaunchParams.usagePool` 继承父的池，用量闸判的才是父子合计。
- **何时重新考虑**：无。

### 决策 11：流式切分器与解析器同源维护 wire format

- **备选**：先攒完整响应再解析，不流式切分。
- **为什么选它**：`ReActStreamSplitter` 边收边发 `response_user` 的 `<message>` 实体感知增量，其余只缓冲；原生思维链不经信封直发 `thought`。未闭合标签在 flush 时丢弃，残缺信封由 `parseResponse` 兜底回灌。
- **何时重新考虑**：无。

## 3. 代码地图

| 位置                                                                    | 职责                                                                                                                                                                                                     |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/server/modules/agent/application/service/react-loop.ts`            | 主循环：三个接缝（视图 / 守卫 / 遥测标记）、`commit`、批调度（`executeBatch` / `runConcurrent`）、空响应与解析失败处理、sentinel catch                                                                   |
| `src/server/modules/agent/application/service/agent-run-executor.ts`    | `createRun`（预算、用量池、trailer、瞬态 hooks 与投影器）、`launch` / `execute`（拉流、落库工件分流、遥测 observe 与终态刷写、`TraceContext.bindRun`、终态补发）、`cancel`、HITL 目标解析、`executeTool` |
| `src/server/modules/agent/domain/model/agent-run.entity.ts`             | `AgentRun` 聚合：状态机、`append` 终态守卫、中止信号、待输入状态                                                                                                                                         |
| `src/server/modules/agent/domain/model/react-message.ts`                | 信封 codec：`parseResponse` / `serializeAction`、`ReActStreamSplitter`、空响应与解析错误文案、合成 `responseUser`                                                                                        |
| `src/server/modules/agent/domain/model/run-log.ts`                      | 日志镜像写入面：`appendRow` / `resultRow`，行 → 落库工件                                                                                                                                                 |
| `src/server/modules/agent/domain/model/hook.ts`                         | `Hook` / `LoopGuards` / `UsagePool`、`StopLoop` / `ContinueTick` sentinel                                                                                                                                |
| `src/server/modules/agent/application/hooks/`                           | 三个守卫与 `HOOK_TYPES` 登记表（顺序即 review 顺序）                                                                                                                                                     |
| `src/server/modules/agent/application/service/base-prompt.ts`           | `BASE_PROMPT`（规则段）与 `SUBAGENT_PROMPT`                                                                                                                                                              |
| `src/server/modules/agent/application/service/run-context-projector.ts` | 视图接缝（规则见 context 的技术方案）                                                                                                                                                                    |
| `src/server/modules/agent/domain/port/agent-run-context.port.ts`        | `AgentRunContext` / `ParsedAction` / `ToolExecutor` / `ToolRunResult`                                                                                                                                    |
| `src/server/utils/mergeGenerators.ts`                                   | 并发段汇流内核：事件实时交织、返回值按入参序收集                                                                                                                                                         |
| `src/server/modules/conversation/domain/config/fragments/guard.ts`      | 守卫阈值配置片段与默认值                                                                                                                                                                                 |

**约定**：行簿记统一走 `commit(ctx, row)`；工具经 `ToolExecutor`（执行器的 `executeTool`：工具集校验 → 容器取工具 → `new ToolCall` → `execute`），编造或预设关闭的工具名抛 `ToolNotFoundError`，整个作业失败；`LEGACY_TOOL_NAMES` 把旧工具名映射到新名。

## 4. 数据模型

**运行事件**（`RunEvent`，经 `run.append` 变成 `EnrichedEvent { runId, at }`）

| 事件                                                        | 字段                                | 去向                           |
| ----------------------------------------------------------- | ----------------------------------- | ------------------------------ |
| `start`                                                     | —                                   | 流                             |
| `thought`                                                   | `content`                           | 流（原生思维链分片）           |
| `text_chunk`                                                | `content`                           | 流（回答正文增量，不落库）     |
| `upstream_retry`                                            | `attempt`、`max`、`code`、`delayMs` | 流（透明重试信号，不计入正文） |
| `tool_call` / `tool_progress` / `tool_result`               | 见 tools 的技术方案                 | 流                             |
| `final` / `cancelled { reason }` / `error { error, code? }` | —                                   | 流，最后一条                   |

**落库工件**（`PERSISTED_EVENT_TYPES`，不进 run 内存事件流，由运行器写事件日志）：`round { content, responseId? }`、`observation { content, tool?, digest? }`、`resource { handle }`、`compact { … }`。

**日志镜像行**（`LogRow`）：`assistant_output { content, responseId? }`、`tool_result { observation, tool?, digest? }`、`resource { handle }`、`compact`。`resultRow` 决定一次工具执行落成什么：`load` 首次成功 → `resource`；重复加载 → 一句"已加载"；其余 → `Observation` 回灌带摘要。

**AgentRun 状态机**：`initialized → running → completed | failed | cancelled`；终态只能进一次。

**信封 wire format**

```text
<tool_call>
  <tool>write_file</tool>
  <input>
    <path>src/a.ts</path>
    <content><![CDATA[ if (a < b) { … } ]]></content>
  </input>
</tool_call>
```

解析规则：`<tool_call>` 块 = 一个动作，多块 = 一批；无包裹的裸 `<tool>` / `<input>` 按单动作兼容；`<input>` 子标签 → 键值，值优先按 JSON 字面量取（number / bool / null / 数组 / 对象），失败作字面字符串；无子标签回退 JSON 对象串；缺 `<input>` 视作 `{}`。`decodeXml` 处理 CDATA 与五种实体。

**守卫配置**（会话配置 `guard`，可为 null = 全关）：`maxIterations` 默认 1000、`maxTokenUsage` 默认 1,000,000、`stuckThreshold` 默认 5。累计用量按 `estimateTokens(本 tick 实际发送的视图)` 累加到作业级用量池（父与全部子 agent 共用一份）；打转签名集与步数按每个 agent 自己的动作序列计。

## 5. 核心流程

### 5.1 主循环——一个 tick 的全部分支

```mermaid
flowchart TD
    START([run 启动]) --> TICK
    TICK[tick 开头：throwIfAborted] --> PROJ[project：本 tick 视图]
    PROJ -- 溢出：commit 解释，StopLoop --> FINAL
    PROJ --> CHAT[chat 流式：text_chunk / thought]
    CHAT --> ROUND[commit 原话]
    ROUND -- 空响应：提示，最多两次 --> TICK
    ROUND -- 连续第三次空 --> FAIL[throw No response]
    ROUND --> PARSE[parseResponse]
    PARSE -- 失败：回灌错误，不进守卫 --> TICK
    PARSE --> GUARD[守卫 review]
    GUARD -- ContinueTick --> TICK
    GUARD -- StopLoop：代答 --> FINAL
    GUARD --> ACT{动作}
    ACT -- response_user 送达 --> FINAL
    ACT -- 其余：执行，回灌结果 --> TICK
    CHAT -. abort .-> CANCEL([cancelled])
    FINAL([循环返回，执行器补发 final])
    FAIL --> FAILED([run.fail])
```

读法：回到 `TICK` 的只有四条路——空响应提示、解析失败回灌、守卫 `ContinueTick`、正常回灌结果。进 `final` 的出口有三个（回答送达、守卫代答、溢出解释），作业记为完成；`No response from model` 与其他异常走 `run.fail`，作业按错误分类记失败或中断；任意时刻的 abort 走 `cancelled`。终态事件都由执行器补发、必为流上最后一条。守卫内部与批调度的细节见 5.2。

### 5.2 一个 tick——放行、守卫拦下、回答退出三条出路

```mermaid
sequenceDiagram
    autonumber
    participant Runner as JobRunner
    participant Exec as AgentRunExecutor<br/>ReactLoop
    participant Proj as RunContextProjector
    participant LLM as 模型服务商
    participant Guard as LoopGuards
    participant Tool as ToolCall
    participant PG as Postgres<br/>conversation_events

    Runner->>Exec: 拉取下一个事件
    Exec->>Proj: project(ctx)
    Proj-->>Exec: 视图（越过阈值时已先压缩）
    Exec->>LLM: chat(视图, stop = Observation:)
    LLM-->>Exec: text_chunk / thought / upstream_retry，边收边发
    Exec--)Runner: round 工件（模型原话）
    Runner->>PG: INSERT assistant_output
    Exec->>Exec: parseResponse 解出动作
    Exec->>Guard: review(动作已解析、未执行)
    alt 放行
        Guard-->>Exec: 继续
        Exec->>Tool: execute
        Tool--)Runner: tool_call / tool_progress / tool_result
        Tool-->>Exec: observation + status + digest
        Exec--)Runner: observation 或 resource 工件
        Runner->>PG: INSERT tool_result / resource
    else 某道闸拦下
        Guard--)Runner: text_chunk（代答一句）
        Guard--)Runner: round 工件（合成的 response_user）
        Guard--xExec: throw StopLoop
        Exec--)Runner: final
    else 动作是 response_user 且送达
        Exec--)Runner: round 工件（正文已随流发出）
        Exec--)Runner: final
    end
    Runner->>Exec: 拉取下一个事件（读到终态即停）
```

要点：空响应与解析失败在 `parse` 前后就处理——空响应 `commit` 一条提示 `continue`，解析失败 `commit` 一条错误 `continue`，两者都不进守卫。工具抛错不终止本轮：`ToolCall` 记为 failed，流出 `tool_error`，`resultRow` 照常回灌。多动作批按发射序过批：连续读工具经 `mergeGenerators` 并发、事件实时交织，写工具独自执行；结果按发射序回灌（配对不变式）。

### 5.3 拉模型与终态——取消从外面来

```mermaid
sequenceDiagram
    autonumber
    participant Ctrl as JobControl
    participant Exec as AgentRunExecutor
    participant Run as AgentRun
    participant LLM as 模型服务商 / 工具
    participant Runner as JobRunner

    Runner->>Exec: launch(params)
    Exec->>Run: new AgentRun，登记 activeRuns
    Exec--)Runner: start
    Note over Exec,LLM: 循环进行中，运行器逐个拉事件、落库、再拉
    Ctrl->>Exec: cancel(runId, reason)
    Exec->>Run: cancel(reason)
    Run->>Run: abortController.abort，标记终止，记下 cancelled 事件
    Run--)LLM: 中止信号：模型流停、工具子进程被杀、等待输入以未提交结束
    LLM--xExec: 循环抛出中止
    Note over Exec: run.isTerminated → 不再 fail，终态事件补给记录器
    Exec--)Runner: 补发 cancelled（launch 流的最后一条）
    Runner->>Exec: 读到终态，停止拉取
```

要点：`cancel` 对已终止的 run 返回 null——静默丢弃，兼容外部取消与循环自然结束的竞态；本实例不持有该 run 时 `cancel` 返回 false，取消经控制通道路由到持有者（见 jobs）。运行器靠"终态事件是最后一条"收敛作业。

### 5.4 子 agent——同一循环，父信号传播

```mermaid
sequenceDiagram
    autonumber
    participant Parent as 父 run<br/>ReactLoop
    participant Sub as call_subagents
    participant Exec as AgentRunExecutor
    participant Child as 子 run × N<br/>ReactLoop
    participant Runner as JobRunner

    Parent->>Sub: execute(子任务列表)
    Sub->>Exec: launch × N（SUBAGENT_PROMPT 前缀，parentSignal，父预设减 call_subagents）
    Exec->>Child: 各自独立循环，事件汇入父 run 的事件流
    Child-->>Sub: response_user 的结果（allSettled 逐个收集）
    Note over Sub,Child: 子 run 提问或需审批 → 越级上报到人（见 hitl）
    Sub-->>Parent: 各子任务结果（成功 / 失败及原因）
    Note over Parent: 父 run 被取消 → parentSignal abort → 子 run 跟着取消
```

要点：子 agent 的保留区各自独立、不落库（context 的技术方案）；守卫用父的 resolved config；累计用量记在父子共享的用量池上，打转签名集与步数是子 run 自己的实例。

## 6. 非功能性设计

**一致性与并发**：镜像与落库一一对应靠拉模型；并发段只对无副作用的读工具开放，`mergeGenerators` 保证返回值按入参序，任一失败整段抛错；终态仲裁在 `AgentRun` 内——`append` / `complete` / `fail` 都带终止守卫。

**可用性**：空响应（两次容忍）、解析失败、单个工具失败、上游首片前瞬时故障（透明重试）都不终止循环；首片后上游断流 → 循环抛错 → `run.fail` 带分类码，作业按中断处理；取消与中止是控制流退出，不是故障。

**性能**：流式切分边收边发，不等完整响应；前缀缓存靠"两段 system 不变、提示追加在末尾"；成本守卫每 tick 对实际发送的视图估一次 token（`estimateTokens`）。

**安全**：`stop` 序列防模型伪造观察；`<untrusted_content>` 由规则段要求当数据；控制工具独占防走向含糊；工具名经工具集校验，编造的名字直接让作业失败而不是静默。

## 7. 测试范围

**必须覆盖**（已有）：

| 场景 / 规则                                                                         | 测试文件                                                                                                                                            |
| ----------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| 主循环：读并发 / 写栅栏、控制工具独占、加载记录落行、摘要落库、空响应与解析失败路径 | `tests/server/modules/agent/application/service/react-loop.test.ts`                                                                                 |
| 执行器：拉流、终态补发、取消、父信号传播、上报登记                                  | `tests/server/modules/agent/application/service/agent-run-executor.launch.test.ts`、`agent-run-executor.test.ts`                                    |
| 聚合：终态守卫、待输入                                                              | `tests/server/modules/agent/domain/model/agent-run.entity.test.ts`                                                                                  |
| 守卫：回答放行、计数、签名                                                          | `tests/server/modules/agent/application/hooks/hooks.test.ts`、`cumulative-budget-hook.test.ts`、`max-iterations-hook.test.ts`、`stuck-hook.test.ts` |
| 全链路：挂死 / 半截 JSON / 首片前 5xx                                               | `tests/e2e/jobs.upstream-faults.test.ts`                                                                                                            |

- **不测与原因**：模型是否遵守信封格式——属评测范畴；切分器的逐字节行为若有单测以其为准，本文不展开。

## 8. 风险与待确认

- **子 agent 的步数与打转仍各自计**：用量已共享池（spec tools §4.8），但步数上限与打转检测按每个 agent 自己的动作序列判——N 个子 agent 各有完整的步数额度。重新设计子 agent 的资源与权限分配时一并看。
- **`guard` 为 null 时三道守卫全部关闭**：没有兜底默认，配置漏掉就没有任何 runaway 保护。
- **`stop: ['Observation:']` 会截停正文**：模型若在回答正文里写到这个词，回答会被截断；规则段禁止它续写观察，但没有转义手段。
- **第三次空响应判整个 run 失败**：不是代答收尾而是失败——作业可重试，但用户看到的是错误而非说明。
- **解析器宽松**：裸 `<tool>` / `<input>` 兼容与切分器丢弃未闭合标签，让残缺信封只靠 `parseResponse` 兜底回灌；如果模型持续产出半截信封，会来回空转直到卡死守卫拦下。
