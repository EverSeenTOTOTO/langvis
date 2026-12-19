# 取消

用户在 CLI 按 Esc，或网页端调用取消接口。同一个接口覆盖作业生命周期的各个时间点，
接口总是返回成功，重复取消没有副作用。

四个功能点，各一张图：

[1 取消请求落库](#1-取消请求落库) → [2 通知持有者并中止](#2-通知持有者并中止) →
[3 持有者已死：看门狗收敛](#3-持有者已死看门狗收敛) → [4 收尾](#4-收尾)

## 1 取消请求落库

所有取消都从这里进来。数据库先落下取消意图，接口就返回，不等执行侧真的停下。

```mermaid
sequenceDiagram
    autonumber
    actor User as 用户
    participant CLI as CLI
    participant API as JobController<br/>POST /api/chat/cancel
    participant Conv as ConversationService
    participant PG as Postgres<br/>jobs

    User->>CLI: Esc
    CLI->>CLI: 本地先置为空闲
    CLI->>API: POST /api/chat/cancel/会话id（reason）
    API->>Conv: 会话归属校验
    API->>Conv: cancelActive
    Conv->>PG: 一个事务，按作业当前状态分流
    alt 排队中，还没被认领
        Note over PG: pending 直接转 cancelled，带原因<br/>这条消息没进过事件日志，快照里随之消失
    else 运行中
        Note over PG: 只置 cancelRequested 与原因，状态仍是 running
    end
    Conv-->>API: 已取消的、待中止的作业
    API-->>CLI: 201
    Note over API: 排队中的到此为止；运行中的接着去通知持有者
```

- 已终态、或根本没有作业时也返回 201，什么都不会改。
- 排队中的消息取消后不留痕迹：没进日志，也不发流事件。已经进日志的轮次只能整轮截断（`rewind`），那是另一条链路。
- 运行中的作业分两步：先落取消意图，再通知执行侧。两步之间它可能自己跑完了，终态只能写一次，谁先写成谁算。

## 2 通知持有者并中止

持有者还活着的情况。取消要送到持有这个作业的那台实例上。

```mermaid
sequenceDiagram
    autonumber
    participant API as JobController
    participant Ctrl as JobControl
    participant Engine as AgentRunExecutor
    participant Run as AgentRun
    participant Wait as 在途的等待<br/>模型流 · 工具子进程 · 用户输入

    API->>Ctrl: requestCancel(job, reason)，运行中的作业逐个通知
    alt 本实例持有这个作业
        Ctrl->>Engine: cancel(runId, reason)
    else 别的实例持有
        Ctrl-)Ctrl: 经控制通道通知持有者，不等应答
        Note over Ctrl,Engine: 持有者收到后调同一个 cancel
    end
    Engine->>Run: 中止信号触发，记下 cancelled
    Run--xWait: 在途的模型流被中止
    Run--xWait: 工具子进程被杀
    Note over Wait: 等待用户输入（ask_user、审批表单）立即以未提交结束
    Note over Engine: 终态事件 cancelled 是 launch 流的最后一条<br/>运行器读到它以后收尾，见第 4 节
```

- 中止是一个信号，同时打断三件事：等模型、等工具、等人。已经写进日志的行不动。
- 子 agent 跟着父作业取消：父 run 的中止信号传给每个子 run。
- 通知发出后没人接（持有者刚死），作业带着取消标记等看门狗来收，见下一节。

## 3 持有者已死：看门狗收敛

持有者的心跳停了（崩溃、失联、被杀），租约到期。有没有取消请求都走这里：
带取消标记的收敛成 `cancelled`，没带的收敛成 `interrupted`。

```mermaid
sequenceDiagram
    autonumber
    participant PG as Postgres<br/>jobs
    participant WD as JobWatchdog<br/>每 5 秒一次
    participant Conv as ConversationService
    participant Stream as Redis Stream<br/>job:作业id:events
    participant SSE as JobStreamer
    participant CLI as CLI

    WD->>PG: reclaimExpired：租约过期的 running 作业
    PG-->>WD: 已置终态的作业行
    Note over PG: 带取消标记 → cancelled<br/>没带 → interrupted
    opt 收敛成 interrupted
        WD->>Stream: 读出最后一个 round 之后的 text_chunk
        Stream-->>WD: 半截文本
    end
    WD->>Conv: recordTerminal：写 turn_ended（interrupted 的带上半截文本）
    WD->>Stream: 流尾补一条终态，设 24 小时过期
    WD-)SSE: 经会话通道发布 job_ended
    Stream-->>SSE: 阻塞读拿到终态
    SSE-->>CLI: run_events（终态）
```

- 每个实例都在跑看门狗。收敛是一次带条件的更新，谁先到谁处理，只会发生一次。
- 收敛成 `cancelled` 时不留半截文本；`interrupted` 才从流里捞出半截文本落库，重画后还能看到。
- 运行器如果还活着但丢了租约（心跳更新失败），它会自己停手，收尾交给看门狗。

## 4 收尾

持有者停下之后，运行器用一次事务把作业和轮次写成终态。

```mermaid
sequenceDiagram
    autonumber
    participant Runner as JobRunner
    participant Conv as ConversationService
    participant PG as Postgres<br/>jobs · conversation_events
    participant Stream as Redis Stream<br/>job:作业id:events
    participant SSE as JobStreamer
    participant CLI as CLI

    Runner->>Conv: finalizeTurn(cancelled, 半截文本)：一个事务
    Conv->>PG: UPDATE jobs：running 转 cancelled
    Conv->>PG: INSERT assistant_partial（有半截文本时）与 turn_ended
    Conv-->>Runner: true
    Runner->>Conv: usageFrame
    Runner-)SSE: 经会话通道发用量帧
    Runner->>Stream: XADD cancelled，设 24 小时过期
    Runner-)SSE: 经会话通道发布 job_ended
    Stream-->>SSE: 阻塞读拿到 cancelled
    SSE-->>CLI: run_events（cancelled）
    CLI-->>CLI: 这条回答标为已取消
```

- 更新没成功（看门狗已经收敛过）时运行器到此为止，终态和流尾由收敛方负责。
- 完成与失败的收尾是同一个函数，只是终态和流上的最后一条不同。

## 各时间点的效果

| 取消时作业处在     | 数据库                                        | 流上                            | 用户看到                           |
| ------------------ | --------------------------------------------- | ------------------------------- | ---------------------------------- |
| 排队中，未被认领   | 直接 `cancelled`                              | 没有事件                        | 这条提问从列表里消失               |
| 运行中，持有者活着 | `cancelRequested`，随后由运行器写 `cancelled` | 终态事件 `cancelled` 是最后一条 | 半截回答保留，标为已取消           |
| 运行中，持有者已死 | `cancelRequested`，由看门狗写 `cancelled`     | 看门狗补终态                    | 半截回答不落库，重画后只剩取消原因 |
| 等待用户输入       | 同运行中                                      | 表单不再等待，随后 `cancelled`  | 表单作废                           |
| 已终态             | 不变                                          | 不变                            | 无                                 |

- 最新一轮可以重试，不论上一次是完成、失败还是取消。重试是同一轮的新一次尝试，只能追加在日志末尾。
