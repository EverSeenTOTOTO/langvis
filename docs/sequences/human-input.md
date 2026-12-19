# 等待用户输入

工具执行到一半需要人回应：授权门弹出的审批表单，或模型主动调 `ask_user` 提问。
两条路在服务端是同一条：审批表单内部就是一次 `ask_user`。

四个功能点，各一张图：

[1 授权门：问不问人](#1-授权门问不问人) → [2 提交：送到目标 run](#2-提交送到目标-run) →
[3 作答之后：放行还是拒绝](#3-作答之后放行还是拒绝) → [4 子 agent 越级上报](#4-子-agent-越级上报)

## 1 授权门：问不问人

以 `bash` 要执行一条敏感命令为例。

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

- grant 落在工作目录的 `.langvis/grants.json`，按路径记，跨 run、跨子 agent 继承。命令级的审批不持久，每次都问。
- 模型直接调 `ask_user` 不经过授权门，但从 `beginAwaitInput` 往下完全一样。
- 等待期间用户按 Esc 取消的是整个作业，走[取消](../../specs/jobs/tech.md)那条链路。

## 2 提交：送到目标 run

表单已经弹到人面前。答案经控制器、控制面，回到阻塞中的那个 run。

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

- 作业 id 就是 run id。请求 id（`requestId`）只在回答子 agent 的提问时出现，见第 4 节。
- 归属校验在提交之前：作业的归属跟着会话走，不是本人的作业和作业不存在回同一个 404，响应体一致。
- 放弃表单必须发 `action: 'cancel'`，服务端把它当「用户拒绝」，而不是一份空答案。
- 没有轮询：提交直接唤醒阻塞中的等待者。

## 3 作答之后：放行还是拒绝

等待结束，授权门按用户的选择收尾。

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

- 拒绝、放弃、超时在授权门眼里是一回事：都按「用户拒绝」处理。
- 工具以失败结束之后走的是[工具执行](tool-execution.md#2-执行)里抛错的那条路：流出 `tool_error`，模型看到一句错误说明。

## 4 子 agent 越级上报

子 agent 也可以提问、也需要审批。它的请求不经父 agent，直接到人。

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

- 不能沿用父调用自己的 callId：客户端对 `call_subagents` 的 callId 是静默的，不会弹表单。
- 并行的子任务可以同时有多条待答，靠 `requestId` 区分。
- 子 agent 与父 agent 在同一进程，跨实例只需要按父作业路由。
