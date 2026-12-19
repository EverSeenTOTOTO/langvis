# 重连对话

SSE 连接断开之后，CLI 带着游标重新挂流。断开的来源有三种：网络抖动、服务重启、服务端回收空闲连接。

五个功能点，各一张图：

[1 重连握手](#1-重连握手) → [2 游标有效：从断点续传](#2-游标有效从断点续传) → [3 游标失效与重画](#3-游标失效与重画) →
[4 刚结束的作业](#4-刚结束的作业) → [5 空闲回收与轮询](#5-空闲回收与轮询)

## 1 重连握手

连接断了，客户端退避重试。服务端的准入和首次挂流一样（见[冷启动的挂流](cold-start.md#4-挂流)），只是多带一个游标。

```mermaid
sequenceDiagram
    autonumber
    participant CLI as CLI<br/>useAgentStream
    participant SSEIO as LangvisSSE<br/>重连与退避
    participant API as JobController<br/>GET /api/chat/activate
    participant Conv as ConversationService
    participant SSE as JobStreamer<br/>JobConnection

    Note over CLI,SSE: 连接在途断开，客户端记着已处理到 seq=N
    SSEIO->>SSEIO: 退避 5 秒 × 2 的重试次数，上限 60 秒
    SSEIO->>API: GET /api/chat/activate/会话id?sinceJob=作业id&sinceSeq=N
    Note over API: 认证与归属校验同首次挂流
    API->>Conv: requireConversation(会话id, 用户)
    Conv-->>API: 会话（不是本人 → 404）
    API->>SSE: attach({会话id, req, res, since: {jobId, seq}})，立即返回
    SSE-->>CLI: 响应头 + connected
    SSE->>Conv: usageFrame
    Conv-->>SSE: 已用 / 总量
    SSE-->>CLI: conversation_usage
    SSE->>Conv: activeJob
    Conv-->>SSE: 在途作业，正是游标指向的那个
    SSE-->>CLI: job{running}
    Note over SSE: 接下来按游标是否有效分流，见后三节
```

- `connected` 只在第一次建连时触发界面的 onOpen，重连不重复。
- 游标是客户端已处理的最后一条事件的 `seq`，开区间：服务端从它之后补发，不丢不重。
- 挂流时一共有五种情况，对照表在[文末](#挂流时的五种情况)。

## 2 游标有效：从断点续传

最常见的情形：作业还在跑，游标指着的条目还在流里。

```mermaid
sequenceDiagram
    autonumber
    participant SSE as JobStreamer<br/>JobConnection
    participant Stream as Redis Stream<br/>job:作业id:events
    participant CLI as CLI

    SSE->>Stream: firstSeq
    Note over SSE,Stream: 流头不晚于游标，游标有效
    SSE->>SSE: cursor = N
    SSE->>Stream: 读 N 之后的条目（阻塞 250 毫秒）
    Stream-->>SSE: 条目
    SSE-->>CLI: run_events（每条带 seq）
    Note over SSE,Stream: 没有条目就等：通知一到或阻塞读超时后继续
    SSE->>Stream: 继续读，直到终态
```

- 终态一旦送达，客户端主动作废游标，连接回到空闲，之后重连不带游标。
- 作业流在 Redis 里，不在进程内存里，重连到任意一台实例都能续。

## 3 游标失效与重画

两种情况服务端补不回来：Redis Stream 有上限，旧条目被裁剪；或者那个作业的流已经过期（终态后 24 小时）。
这时服务端要求客户端按消息快照重画。

```mermaid
sequenceDiagram
    autonumber
    participant SSE as JobStreamer<br/>JobConnection
    participant Stream as Redis Stream
    participant CLI as CLI<br/>useAgentStream
    participant API as ConversationController
    participant Conv as ConversationService

    Note over SSE,Stream: attach 时带了游标（握手见第 1 节）
    SSE->>Conv: activeJob
    SSE->>Stream: firstSeq
    alt 有在途作业，但游标低于流头
        SSE-->>CLI: job{running}
        SSE-->>CLI: resync（stream trimmed below cursor）
        SSE->>SSE: cursor 保持 0，从头回放
    else 没有在途作业，游标指向的作业流已过期
        SSE-->>CLI: resync（job stream expired）
    end
    CLI->>CLI: 暂停处理新到的帧，作废游标
    CLI->>API: GET /api/conversation/:id/messages
    API->>Conv: getMessages(会话id, 当前用户)
    Conv-->>API: 气泡列表
    API-->>CLI: 消息快照
    CLI->>CLI: 清掉在途渲染，按快照重画
    CLI->>CLI: 恢复处理压后的帧
```

- 重画期间到达的帧先压着，快照画完再处理，所以在途作业从头回放的内容不会和快照叠在一起。
- 「流已过期」还包括作业不存在、或不属于这个会话。
- 快照里在途轮次只有提问，回答由回放的帧补上，见[冷启动对话的历史回放](cold-start.md#3-历史回放)。

## 4 刚结束的作业

断线期间作业跑完了，但流还留着。重连时没有在途作业，把剩下的尾巴补完就回空闲。

```mermaid
sequenceDiagram
    autonumber
    participant SSE as JobStreamer<br/>JobConnection
    participant Conv as ConversationService
    participant PG as Postgres<br/>jobs
    participant Stream as Redis Stream<br/>job:作业id:events
    participant CLI as CLI

    Note over CLI,Stream: 断线期间作业跑完了，流还留着
    SSE->>Conv: activeJob
    Conv-->>SSE: 没有在途作业
    SSE->>PG: 查游标指向的作业
    SSE->>Stream: firstSeq
    Note over SSE,Stream: 作业属于本会话、流还在、游标不低于流头
    SSE->>SSE: cursor = N，标记读完即回空闲
    SSE->>Stream: 读 N 之后的条目
    Stream-->>SSE: 剩余条目，最后一条是终态
    SSE-->>CLI: run_events（含 final / cancelled / error / interrupted）
    SSE->>SSE: 读到头，回到空闲
```

- 已终态的作业不会再有终态事件来清场，所以挂流时要先打上「读完即回空闲」的标记。
- 流过期之后再重连，走上一节的「流已过期」。

## 5 空闲回收与轮询

没有在途作业的连接不值得长期持有：每条连接独占一条阻塞读连接。

```mermaid
sequenceDiagram
    autonumber
    participant SSE as JobStreamer<br/>JobConnection
    participant CLI as CLI<br/>LangvisSSE · 会话层
    participant API as JobController
    participant Conv as ConversationService

    Note over SSE: 没有在途作业：每秒醒一次看有没有新通知
    SSE->>CLI: 每 20 秒一行 ping 注释帧
    SSE->>SSE: 空闲满 10 分钟
    SSE-->>CLI: idle_close
    SSE--xCLI: 结束连接
    Note over CLI: 正常收尾，不重连
    loop 每 20 秒
        CLI->>API: GET /api/chat/session/会话id
        API->>Conv: 归属校验 + activeJob
        Conv-->>API: 有没有在途作业
        API-->>CLI: {job}
    end
    Note over CLI,Conv: 一旦有在途作业，或用户要发消息，重新挂流
```

## 挂流时的五种情况

| 挂流时       | 游标                     | 服务端                               | 客户端       | 对应    |
| ------------ | ------------------------ | ------------------------------------ | ------------ | ------- |
| 有在途作业   | 有效，不低于流头         | 从游标之后补发                       | 接着画       | 第 2 节 |
| 有在途作业   | 低于流头                 | `resync`，从流头回放                 | 重画后接回放 | 第 3 节 |
| 没有在途作业 | 指向刚结束的作业，流还在 | 补完尾巴后回空闲                     | 收到终态     | 第 4 节 |
| 没有在途作业 | 流已过期                 | `resync`                             | 按快照重画   | 第 3 节 |
| 任意         | 没带游标                 | 有在途作业就从它的流头回放，否则空闲 | 直接看       | 第 1 节 |

- 流里的条目属于某个作业；换了一个作业，游标作废，从头发。
