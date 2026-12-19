# 冷启动对话

从 CLI 启动到第一条消息回答完毕。后端地址与账号来自环境变量 `LANGVIS_SERVER_URL`、`LANGVIS_EMAIL` / `LANGVIS_PASSWORD`。

整条链路分八个阶段，每个阶段一张图：

[1 登录校验](#1-登录校验) → [2 绑定会话](#2-绑定会话) → [3 历史回放](#3-历史回放) → [4 挂流](#4-挂流) →
[5 发送](#5-发送) → [6 认领与启动](#6-认领与启动) → [7 流式回答](#7-流式回答) → [8 落库与收尾](#8-落库与收尾)

## 1 登录校验

CLI 启动后先确认后端会话。已登录的直接通过，没登录的用环境变量里的账号密码登一次。

```mermaid
sequenceDiagram
    autonumber
    participant CLI as CLI<br/>initializeLangvis
    participant Client as LangvisClient
    participant API as better-auth<br/>/api/auth/*
    participant Disk as ~/.langvis/cookies.json

    CLI->>Client: requireSession
    Client->>Disk: 读出上次保存的 cookie
    Client->>API: GET /api/auth/get-session
    alt cookie 有效
        API-->>Client: 会话用户
        Client-->>CLI: 通过
    else 没有会话（返回空或 401）
        Client--xCLI: LangvisNotLoggedInError
        alt 环境变量里有账号密码
            CLI->>Client: signIn(LANGVIS_EMAIL, LANGVIS_PASSWORD)
            Client->>API: POST /api/auth/sign-in/email
            API-->>Client: 会话 cookie
            Client->>Disk: 写回 cookies.json
        else 没有
            Note over CLI: 报错退出
        end
    end
```

- 登录、绑定会话、历史回放这三步里任何一处失败，终端上都显示成 `langvis: login required (原因)`，括号里才是真实原因。
  后端连不上时括号里是 `fetch failed`，先查 `LANGVIS_SERVER_URL` 和网络。
- 服务端托管的终端不读写本地文件：宿主用 `LANGVIS_SESSION_COOKIE` 注入会话。

## 2 绑定会话

把当前目录对应到一个会话。同一个目录再次启动，接上的是之前那个会话。

```mermaid
sequenceDiagram
    autonumber
    participant CLI as CLI<br/>initializeLangvis
    participant Client as LangvisClient
    participant API as ConversationController
    participant Conv as ConversationService
    participant PG as Postgres

    CLI->>Client: listConversationsByWorkspace(当前目录)
    Client->>API: GET /api/conversation/workspace?workspacePath=…
    API->>Conv: listByWorkspace(工作目录, 当前用户)
    Conv->>PG: 查该用户在这个目录下的会话
    PG-->>Conv: 会话列表
    Conv-->>API: 会话列表
    API-->>Client: conversations
    alt 这个目录已有会话
        Note over CLI: 复用最新的一个
    else 还没有
        CLI->>Client: createConversation('New chat', 当前目录)
        Client->>API: POST /api/conversation
        API->>Conv: create(名称, 当前用户, 工作目录)
        Conv->>PG: INSERT conversation
        Conv-->>API: 新会话
        API-->>Client: 新会话
    end
    CLI->>Client: setLangvisConversation(会话id)
    CLI->>Client: 并行预热模型列表与技能列表
    Note over Client: 另发两个请求（走各自的控制器），必须等完成：<br/>GET /api/models/?type=chat、GET /api/agent/skills
```

- 会话的工作目录就是 CLI 的当前目录，之后的工具都在这里执行。
- 新会话先用占位名 `New chat`，首条消息发出后改成消息摘要。
- 模型与技能的预热必须等完成：Config 构造时会快照模型定义，缓存没就绪 `/model` 对话框是空的。

## 3 历史回放

接上已有会话时拉一次消息快照，界面挂载后重放。新会话跳过这一步。

```mermaid
sequenceDiagram
    autonumber
    participant CLI as CLI<br/>initializeLangvis
    participant Client as LangvisClient
    participant API as ConversationController
    participant Conv as ConversationService<br/>getMessages
    participant PG as Postgres<br/>conversation_events · jobs
    participant UI as 终端历史

    CLI->>Client: getMessages(会话id)
    Client->>API: GET /api/conversation/:id/messages
    API->>Conv: getMessages(会话id, 当前用户)
    Conv->>Conv: 归属校验：会话不是本人的 → 404
    Conv->>PG: 并行读事件日志与活跃作业
    PG-->>Conv: 日志行、排队中的作业
    Conv->>Conv: projectBubbles：日志按轮次归组
    Note over Conv: 已完成的轮次出提问与最终回答<br/>失败或取消的轮次出半截文本或原因<br/>在途轮次只出提问，回答由流来渲染
    Conv-->>API: 气泡列表
    API-->>Client: messages
    Client-->>CLI: messages
    CLI-->>UI: 构造历史记录，界面挂载后重放
```

- 只对会话本人开放：别人的会话和不存在回同一个 404。
- 历史只读事件日志，不看模型看到的视图。压缩之后模型看到的是摘要，气泡仍然是完整的问答。
- 排队中的消息还没进日志，快照从作业表里补上，带 `pending` 状态。
- 断线重连要求重画时走的也是这个接口，见[重连对话](reconnect.md#3-游标失效与重画)。

## 4 挂流

界面连上会话的事件流。请求先到控制器（认证由全局 `AuthGuard` 统一完成），归属校验通过后交给流端点，
由它在同一条响应上持续下发帧。每条 SSE 连接是一个独立观众。

```mermaid
sequenceDiagram
    autonumber
    participant CLI as CLI<br/>useAgentStream · LangvisSSE
    participant API as JobController<br/>GET /api/chat/activate
    participant Conv as ConversationService
    participant SSE as JobStreamer<br/>JobConnection

    CLI->>API: GET /api/chat/activate/会话id（首次不带游标）
    Note over API: 认证已由全局 AuthGuard 完成，控制器只做归属校验
    API->>Conv: requireConversation(会话id, 用户)
    Conv-->>API: 会话（不是本人 → 404）
    API->>SSE: attach({会话id, req, res})，立即返回
    SSE-->>CLI: 响应头 200：text/event-stream、X-Accel-Buffering: no
    SSE->>SSE: 监听连接关闭，启动 20 秒一次的 ping
    SSE-->>CLI: connected
    SSE->>SSE: 订阅这个会话的通知
    SSE->>Conv: usageFrame
    Conv-->>SSE: 已用 / 总量
    SSE-->>CLI: conversation_usage
    SSE->>Conv: activeJob
    Conv-->>SSE: 没有在途作业
    Note over SSE: 进入循环：空闲时每秒醒一次等通知<br/>有在途作业就从它的作业流阻塞读
```

- 控制器只做准入：归属校验，然后把请求和响应对象交给流端点，自己不写任何帧。
- 响应头里 `X-Accel-Buffering: no` 是给反向代理看的，否则增量帧会被攒包，流式效果没了。
- 快照与流不重叠：进行中那一轮的回答只从流上来，界面不会重复渲染。
- 空闲满 10 分钟连接会被回收，之后转轮询，见[重连对话](reconnect.md#5-空闲回收与轮询)。

## 5 发送

用户发出第一条消息。接口只入队就返回。

```mermaid
sequenceDiagram
    autonumber
    actor User as 用户
    participant CLI as CLI
    participant API as JobController<br/>POST /api/chat/start
    participant Conv as ConversationService
    participant PG as Postgres<br/>jobs
    participant Sched as JobScheduler
    participant SSE as JobStreamer

    User->>CLI: 输入「ls」
    CLI->>API: POST /api/chat/start/会话id（content, clientRequestId）
    API->>Conv: startTurn(会话id, 用户, 消息, clientRequestId)
    Conv->>Conv: 会话归属校验
    alt 这个 clientRequestId 已经建过作业（网络重发了同一条）
        Conv-->>API: 已有的那个作业，deduped = true
    else 新请求
        Conv->>Conv: 解析工作目录，展开 @file
        Conv->>PG: INSERT jobs（pending，载荷 = 消息内容）
        Conv-)Sched: 发入队信号 jobs.pending → kick()：现在就扫一轮队列并认领
        Conv-->>API: 新作业，deduped = false
    end
    opt 这个会话上已有别的作业在跑
        API->>PG: 查会话上的活跃作业
        API-)SSE: 经会话通道发布 queued
        SSE-->>CLI: queued
    end
    API-->>CLI: 201 {messageId, jobId, deduped}
```

- `clientRequestId` 是幂等键，CLI 每次提交新生成一个。同一个键再来一次不会重复建作业：返回原来的 `jobId`，`deduped` 为 true，也不再发一次 `queued`。
- `kick()` 是催调度器：入队后服务层发一个进程内的 `jobs.pending` 信号，调度器收到就立刻扫一轮队列并认领（平时每秒清扫一次兜底），新消息不必等到下一个整秒。
- 返回的 `messageId` 就是这一轮的 id：作业被认领时，它成为日志里 `user_input` 行的 id。
- 排在别的作业后面时客户端收到 `queued` 帧，自己是队首则没有这一帧，马上开跑。

## 6 认领与启动

作业在队列里等调度器。调度器定时清扫，也被入队信号即时唤醒。

```mermaid
sequenceDiagram
    autonumber
    participant Sched as JobScheduler
    participant PG as Postgres<br/>jobs · conversation_events
    participant Conv as ConversationService
    participant SSE as JobStreamer
    participant CLI as CLI
    participant Runner as JobRunner

    Sched->>PG: findClaimable（并发有余量才认领）
    Sched->>Conv: claimJob(作业, 本实例, 租约到期时间)
    Conv->>PG: 一个事务：会话锁，pending 转 running，写入 user_input 行
    Conv-->>Sched: 作业（running）
    Sched-)SSE: 经会话通道发布 job_started
    SSE-->>CLI: job{running}
    Sched->>Runner: start(job)：后台运行，不等待
    Note over Runner: 运行器接着备齐上下文并启动引擎，见下一阶段
```

- 用户输入行要等作业被认领时才写进事件日志，所以日志始终按轮次连续，排队中的消息不会先出现在历史里。
- 认领失败说明作业被别的实例拿走、或同一会话已有作业在跑，调度器跳过它继续。
- 每个实例的调度器都在认领，认领是一次带条件的更新，同一个作业只会被拿走一次。

## 7 流式回答

运行器驱动引擎。引擎本身是一个事件流，运行器不停地从里面拉事件，引擎被拉到才执行；
吐出来的事件由运行器决定是落库还是写作业流。

```mermaid
sequenceDiagram
    autonumber
    participant Runner as JobRunner
    participant Engine as AgentRunExecutor
    participant ReactLoop as ReactLoop<br/>主循环
    participant LLM as 模型服务商
    participant Stream as Redis Stream<br/>job:作业id:events
    participant SSE as JobStreamer
    participant CLI as CLI

    Runner->>Runner: 备齐运行时配置、工作目录、事件日志、会话环境
    Runner->>Engine: launch(参数)：换回引擎的事件流，这时引擎还没开跑
    Runner->>Runner: 启动租约心跳：每 3 秒续到 10 秒后
    Runner->>Engine: 拉取下一个事件
    Note over Engine: 这时才真正开跑：建 run 与上下文
    Engine--)Runner: 吐出第一个事件 start（run 进入 running）
    Runner->>Stream: XADD start

    loop 每个 tick
        Runner->>Engine: 拉取下一个事件
        Note over ReactLoop: 投影视图：前缀 ─ 日志投影 ─ 会话环境
        ReactLoop->>LLM: chat（视图）
        LLM-->>ReactLoop: 流式分片
        Note over ReactLoop: 回答正文边收边发 text_chunk<br/>原生思维链发 thought
        Engine--)Runner: 吐出事件 text_chunk / thought
        Runner->>Stream: XADD
        Stream-->>SSE: 阻塞读拿到条目
        SSE-->>CLI: run_events
    end
```

- 是运行器启动引擎，不是反过来：`launch` 只换回一个事件流，引擎在第一次被拉取时才真正开始跑。`start` 是它吐出的第一个事件，不是对运行器的调用。
- 一次拉取对应一个事件；图里一个 tick 只画一次，实际上一步会吐好几个（thought、若干 text_chunk）。
- 引擎产出的事件一律先到运行器：由它决定是落库还是写作业流。CLI 读不到 Redis Stream，帧只能从挂着的 SSE 连接来。
- 视图开头的两条 system 在会话内不变，每步变的只有日志投影和末尾的会话环境，服务商对开头部分的前缀缓存每一步都能命中。
- 视图越过阈值时，调模型之前会先压缩一次，见[触发压缩](compaction.md)。
- 模型要调工具时不发 `text_chunk`，走[工具执行](tool-execution.md)。
- `text_chunk` 只进流、不落库。运行器把它攒在内存里，终态时才随事务落库。

## 8 落库与收尾

模型给出最终回答，作业走到终态。

```mermaid
sequenceDiagram
    autonumber
    participant Engine as AgentRunExecutor<br/>ReactLoop
    participant Runner as JobRunner
    participant Conv as ConversationService
    participant PG as Postgres<br/>jobs · conversation_events
    participant Stream as Redis Stream<br/>job:作业id:events
    participant SSE as JobStreamer
    participant CLI as CLI

    Note over Engine: 模型调用 response_user，回答正文已经以 text_chunk 流完
    Engine->>Engine: commit：日志镜像追加 assistant_output 行（信封原文）
    Engine--)Runner: round 工件
    Runner->>PG: INSERT assistant_output
    Runner->>Engine: 拉取下一个事件
    Engine--)Runner: final（主循环退出，run 完成）
    Runner->>Conv: finalizeTurn：一个事务
    Conv->>PG: UPDATE jobs：running 转 completed（只从 running 写）
    Conv->>PG: INSERT turn_ended
    Conv-->>Runner: true
    Runner->>Conv: usageFrame
    Runner-)SSE: 经会话通道发用量帧
    Runner->>Stream: XADD final，给作业流设 24 小时过期
    Runner-)SSE: 经会话通道发布 job_ended
    Stream-->>SSE: 阻塞读拿到 final
    SSE-->>CLI: conversation_usage、run_events（final）
```

- 终态只能从 `running` 写一次。更新没成功说明看门狗或取消已经收敛过，运行器到此为止，不再发流事件。
- `final` 一定是作业流上的最后一条，之后的重连最多补到它。
- 用量帧和 `job_ended` 走的是会话通道（通知），`final` 走的是作业流（事件本身），两条路互不影响。
- 每类事件写到哪、流不流，见 [README 的「事件的去向」](README.md#事件的去向)。
