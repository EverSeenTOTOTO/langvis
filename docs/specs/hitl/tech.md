# 人机回环 · 技术方案

> 负责人：EverSeen　更新：2026-12-20
> 对应需求：[spec.md](spec.md)
> 分层：接口契约 → [tech.api.md](tech.api.md)；无客户端代码（表单渲染在 langvis-cli）

## 1. 概览

需要人回应的请求有两类，走同一条路：`ask_user` 工具的提问，以及授权门（`AuthorizationProvider.ensureApproved`）弹出的审批表单——后者内部就是调 `ask_user`。run 聚合登记待输入状态并阻塞，`tool_progress { status: 'awaiting_input' }` 流到终端；答案经控制器、控制面回到持有作业的实例，同步唤醒等待者——没有轮询。子 agent 的请求由父 run 的 `call_subagents` 越级上报到人。

```mermaid
flowchart LR
    TOOL[工具<br/>bash · write_file · edit_file] --> AUTH[AuthorizationProvider<br/>ensureApproved]
    AUTH -- 模式短路 / grant 命中 --> TOOL
    AUTH -- 需要确认 --> ASK[AskUser]
    LLM[模型服务商] -- ask_user --> ASK
    ASK --> RUN[AgentRun<br/>beginAwaitInput → waitForInput]
    RUN -. tool_progress awaiting_input .-> STREAM[作业流 → SSE → CLI]
    CLI[CLI 表单] -- POST /api/human-input/:runId --> HC[HumanInputController]
    HC --> CS[ConversationService.ownsJob]
    HC --> JC[JobControl.submitInput]
    JC -- 本实例直达 / 控制通道 3s --> ENG[AgentEngine.submitInput]
    ENG --> RUN
    CHILD[子 run AskUser] -. 越级上报 requestId = 父调用#子run .-> SUB[call_subagents] -. 顶层 tool_progress .-> STREAM
```

**不变量**

- 终态前 `awaiting_input` 必须先于阻塞流出；作业流按引擎顺序落盘，续传不丢不重。
- 归属先于一切：作业不是本人的与作业不存在回同一个 404（响应体一致），提交与查询都一样。
- 客户端放弃表单必须发 `action: 'cancel'`；拒绝、放弃、超时在授权门眼里是一回事——都按"用户拒绝"处理，不是一份空答案。
- grant 只落 `edit-path`（路径键可复用），真相源是 `<workDir>/.langvis/grants.json`，跨 run、跨子 agent 继承；命令级审批不持久：分类器判 `sensitive` 的整条一次 `ensureApproved('exec-cmd')`，`auto` 模式只多放文件读写（分类规则见 tools 的技术方案 §4）。
- 子 agent 的请求不经父 agent：父 run 的 `call_subagents` 把它转成顶层 `tool_progress`，`callId` 合成为 `父调用#子run`——不能沿用父调用的 callId，客户端对 `call_subagents` 自己的 callId 是静默的。
- 等待期间作业仍是 `running`，租约照常续。

## 2. 决策与取舍

### 决策 1：审批表单复用 `ask_user`，两类请求一条路

- **备选**：审批走独立的表单类型与独立的提交接口。
- **为什么选它**：对客户端而言只有一种表单、一种提交；对服务端而言只有一个等待点（`AgentRun.beginAwaitInput / waitForInput`）和一条回传路径。授权门只是在调 `ask_user` 前后加了模式短路与 grant 记录。
- **何时重新考虑**：审批需要结构化的多级选项或附件时。

### 决策 2：同步唤醒，没有轮询；控制面路由到持有者实例

- **备选**：客户端轮询等待状态；答案写库让 run 轮询。
- **为什么选它**：`JobControl.submitInput` 本实例直达引擎，否则经控制通道请求/应答（超时 3s），`AgentEngine.submitInput` 找到目标 run 直接 resolve 等待者——答案到达即继续，作业不会被白等。写库轮询会让每次作答多一个周期，还要清理过期轮询。
- **何时重新考虑**：控制通道的 pub/sub 不可靠到需要落库兜底时。

### 决策 3：放弃 = 拒绝，不是空答案

- **备选**：放弃当作提交了一份空数据。
- **为什么选它**：产品理由同 spec §2；实现约束是客户端放弃表单必须发 `action: 'cancel'`（不是提交空 data），服务端据此走拒绝分支，审批门不会据"空答案"放行。
- **何时重新考虑**：无。

### 决策 4：grant 按路径持久在工作目录，命令不持久

- **备选**：grant 存服务端、按用户全局；全部持久；全部每次问。
- **为什么选它**：路径键有复用价值（同一文件反复编辑），且授权与工作区绑定——换目录就换了一套授权，不会把 A 项目的授权带到 B；`exec-cmd` 的精确命令键复用弱，持久反而危险。
- **何时重新考虑**：出现跨项目复用的安全命令模式。

### 决策 5：越级上报合成 `requestId = 父调用#子run`

- **备选**：子 run 的提问经父 agent 转述；沿用父调用的 callId。
- **为什么选它**：父 agent 转述会让问题失真、也让父有机会替人回答；沿用父 callId 则客户端根本不弹表单。合成 id 让顶层表单有唯一键，`AgentRunExecutor.registerEscalation` 登记 id → 子 run，答案带 `requestId` 回来时 `resolveInputTarget` 据此落到子 run。子 agent 与父同进程，跨实例只需按父作业路由。
- **何时重新考虑**：无。

### 决策 6：默认超时 5 分钟；控制通道超时 3 秒

- **备选**：无限等待；更短超时。
- **为什么选它**：等待期间作业占着租约，无限等会让一个 forgotten 的表单永远占着会话的 running 位；5 分钟够人看一眼复杂审批。控制通道 3 秒是"持有者还在不在"的探针——超时按作业不在任何实例处理（404），由用户刷新重试。
- **何时重新考虑**：表单变复杂到需要更长阅读时间时。

## 3. 代码地图

| 位置                                                                 | 职责                                                                           |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `src/server/modules/job/human-input.controller.ts`                   | HTTP 面：提交与查询；归属校验；`notFound()` 统一 404 响应体                    |
| `src/server/modules/job/application/job-control.ts`                  | `JobControl`：`submitInput` / `inputStatus` 路由到持有者；控制通道请求/应答 3s |
| `src/server/modules/agent/infrastructure/authorization.provider.ts`  | 授权门：模式短路 → grants 命中 → `ask_user`；`grants.json` 读写                |
| `src/server/modules/agent/implementations/tools/AskUser/`            | 提问工具：`beginAwaitInput` → 流出 `awaiting_input` → `waitForInput`           |
| `src/server/modules/agent/domain/model/agent-run.entity.ts`          | `awaitingInput` 状态、`beginAwaitInput` / `waitForInput` / `submitInput`       |
| `src/server/modules/agent/implementations/tools/CallSubagents/`      | 越级上报：合成 requestId、登记、顶层 `tool_progress`；结束时释放登记           |
| `src/server/modules/agent/application/service/agent-run-executor.ts` | `registerEscalation` / `resolveInputTarget` / `submitInput`                    |
| `src/shared/dto/controller/human-input.dto.ts`                       | 提交与查询的 DTO                                                               |

**约定**：以 jobId（= runId）寻址；body 里的 `runId` 是客户端习惯带的冗余字段，以 URL 参数为准；`action` 缺省为 `submit`。

## 4. 数据模型

**AgentRun 的待输入状态**（内存）：`awaitingInput: { formSchema, message } | null`；`waitForInput(timeoutMs, signal)` 返回 `{ submitted, data? }`；取消经 signal 结束等待。

**登记的越级上报**（执行器内存）：`requestId → 子 run` 映射；`call_subagents` 结束时释放全部。

**grants.json**（`<workDir>/.langvis/grants.json`）：`string[]`，元素为已授权的路径键；经 `store.readSection(workDir, 'grants')` 读写。

**控制消息**（`JobChannels`）：`{ kind: 'submit_input', jobId, data, action, requestId? }`，请求/应答，超时 3s。提交时引擎发 `hitl.submitted`（目标 run 与提交人），运行记录据此标 `ask_user` 调用行的「谁答的」。

**流事件**：`tool_progress { callId, data: { status: 'awaiting_input', message, schema, source? } }`，`source` 仅越级上报时有（`{ childRunId, brief }`）。

## 5. 核心流程

### H1 授权门：问不问人——以 `bash` 要执行一条敏感命令为例

```mermaid
sequenceDiagram
    autonumber
    participant Tool as bash
    participant Auth as AuthorizationProvider<br/>ensureApproved
    participant Ask as AskUser
    participant Run as AgentRun
    participant Runner as JobRunner<br/>→ 作业流 → SSE → CLI

    Tool->>Auth: ensureApproved（动作、资源、审批表单）
    Note over Auth: 审批模式来自会话配置 approval.mode
    alt yolo，或 auto 下的文件读写，或这个路径已有 grant
        Auth-->>Tool: 直放
    else 需要人确认
        Auth->>Ask: call（审批表单就是一次提问）
        Ask->>Run: beginAwaitInput：登记表单
        Ask-)Runner: tool_progress { status: awaiting_input, message, schema }
        Ask->>Run: waitForInput（默认 5 分钟）
        Note over Run: 阻塞在这里。作业仍是 running，租约照常续
    end
```

要点：grant 落在工作目录的 `.langvis/grants.json`，按路径记，跨 run、跨子 agent 继承；命令级的审批不持久，每次都问。模型直接调 `ask_user` 不经过授权门，但从 `beginAwaitInput` 往下完全一样。等待期间用户按 Esc 取消的是整个作业，走 jobs 的取消链路。

### H2 提交：送到目标 run——表单已经弹到人面前；答案经控制器、控制面，回到阻塞中的那个 run

```mermaid
sequenceDiagram
    autonumber
    actor User as 用户
    participant CLI as CLI
    participant API as HumanInputController<br/>POST /api/human-input/:jobId
    participant Conv as ConversationService<br/>ownsJob
    participant Ctrl as JobControl
    participant Run as AgentRun

    User->>CLI: 提交（或放弃）
    CLI->>API: POST { data, action: submit | cancel, requestId? }
    API->>Conv: ownsJob(作业id, 当前用户)
    Conv-->>API: 是不是本人的作业
    Note over API: 不是本人 → 404，与作业不存在同一个响应
    API->>Ctrl: submitInput(jobId, data, action, requestId)
    Note over Ctrl: 作业不在本实例 → 经控制通道请求，3 秒超时
    Ctrl->>Run: 经 AgentEngine 与执行器找到目标 run → submitInput(data, action)
    Run->>Run: 记下结果，唤醒等待者
    Ctrl-->>API: success / already_submitted / not_found
    API-->>CLI: 200（已提交 400，不存在 404）
```

要点：作业 id 就是 run id。请求 id（`requestId`）只在回答子 agent 的提问时出现（H4）。归属校验在提交之前，不是本人的作业和作业不存在回同一个 404，响应体一致。放弃走 `action: 'cancel'`（§1 不变量）。没有轮询：提交直接唤醒阻塞中的等待者。

### H3 作答之后：放行还是拒绝——等待结束，授权门按用户的选择收尾

```mermaid
sequenceDiagram
    autonumber
    participant Run as AgentRun
    participant Ask as AskUser
    participant Auth as AuthorizationProvider
    participant Tool as bash

    Run-->>Ask: { submitted, data }
    Ask-->>Auth: { submitted: true, data }
    alt 表单里确认了
        Auth->>Auth: 给这个路径记 grant，下次不再问
        Auth-->>Tool: 放行，工具继续执行
    else 拒绝、放弃或超时
        Auth--xTool: 抛错「用户拒绝授权 …」，工具以失败结束
    end
    Note over Ask: 模型直接调 ask_user 时不经过授权门：<br/>提交的 data 就是工具产出，没提交则回 { submitted: false }
```

要点：三者的统一处理见 §1 不变量。工具以失败结束之后走 tools 技术方案 T2 里抛错的那条路：流出 `tool_error`，模型看到一句错误说明。

### H4 子 agent 越级上报——子 agent 也可以提问、也需要审批；它的请求不经父 agent，直接到人

```mermaid
sequenceDiagram
    autonumber
    participant Child as 子 run<br/>AskUser
    participant Sub as call_subagents<br/>父 run 里的这次调用
    participant Exec as AgentRunExecutor
    participant Runner as JobRunner<br/>→ 作业流 → SSE → CLI
    participant Ctrl as JobControl

    Child-)Sub: awaiting_input：子 run 要问人
    Sub->>Exec: registerEscalation（requestId → 子 run）
    Note over Sub: requestId = 父调用#子run
    Sub-)Runner: 顶层 tool_progress，callId 用这个 requestId<br/>消息末尾注明来自哪个子任务
    Note over Runner,Ctrl: 表单弹到人面前。用户作答走第 2 节的路径，请求里多一个 requestId
    Ctrl->>Exec: submitInput(jobId, data, action, requestId)（经 AgentEngine）
    Exec->>Child: 按 requestId 找到子 run → submitInput
    Child-)Sub: 子 run 继续，后续事件照常汇入父 run
    Note over Sub,Exec: call_subagents 结束时释放全部登记<br/>父 run 被取消，子 run 跟着取消
```

要点：不能沿用父调用自己的 callId——客户端对 `call_subagents` 的 callId 是静默的，不会弹表单。并行的子任务可以同时有多条待答，靠 `requestId` 区分。子 agent 与父 agent 在同一进程，跨实例只需要按父作业路由。

## 6. 非功能性设计

**一致性与并发**：等待是 run 内的 Promise，答案同步 resolve；同一作业多条待答（并行子 agent）各用 `requestId` 区分；重复提交返回 `already_submitted`；持有实例不响应（3s）或租约过期 → `not_found`。

**可用性**：等待期间作业 `running`、心跳续租，不会被看门狗收走；run 被取消时等待以取消结束；`context` 设为 `null` 不影响本功能。

**安全**：归属校验先于提交与查询；404 响应体一致，不泄漏作业是否存在；grant 只落在工作目录，随工作区走；`requestId` 由客户端回传，服务端按登记表解析——未登记的 id 落不到任何 run。

## 7. 测试范围

| 场景 / 规则                                                    | 测试                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AskUser` 与授权门（模式分流、grant 记录、拒绝收尾）           | `tests/server/modules/agent/infrastructure/authorization.provider.test.ts`、`tests/server/modules/agent/implementations/tools/Bash/index.test.ts`                                                                                                                                      |
| 越级上报路由（requestId 登记、答案落子 run、跨实例经控制通道） | `tests/server/modules/agent/implementations/tools/CallSubagents/index.test.ts`、`tests/server/modules/agent/application/service/agent-run-executor.launch.test.ts`、`tests/server/modules/job/application/job-control.test.ts`、`tests/server/controller/HumanInputController.test.ts` |

- **不测与原因**：CLI 表单渲染——在 langvis-cli 仓库。

## 8. 风险与待确认

- **`requestId` 信任客户端回传**：服务端按登记表解析，未登记的 id 落不到任何 run，但登记表本身没有签名——同一作业内的所有者本就有权作答，风险可接受。
- **控制通道 3 秒超时按 404 处理**：持有者活着但慢时，用户会看到"不存在"，需要刷新重试——没有区分"慢"与"不在"。
- **grant 真相源在工作目录**：清理工作区会丢授权；也没有界面查看或撤销已授权路径。
- **`auto` 模式放得太少**（待办）：负责人意向是 auto 应放更多——至少项目内构建 / 测试命令；现在命令仍逐条问。
- **`grants.json` 可能被提交进用户仓库**（待办）：langvis 不往 `.langvis/` 写 `.gitignore`；应自动写一个内容为 `*` 的 `.gitignore`。
