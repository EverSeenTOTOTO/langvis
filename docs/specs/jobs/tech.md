# 对话生成 · 技术方案

> 负责人：EverSeen　更新：2026-12-19
> 对应需求：[spec.md](spec.md)
> 分层：接口契约 → [tech.api.md](tech.api.md) · 前端 → langvis-cli（独立仓库，`packages/core-shell/src/langvis/`），本文不写
>
> 本文 = 概览 + 后端。基线写完整的设计；变更只写改动涉及的部分，且写改动后的完整内容，未变的章节整节删掉。不复述 spec，也不复述其他层文件 — 链接过去。
> 标「可选」的章节按条件删，没标的是基线必填；变更在此之上再删掉所有未涉及的章节。

## 1. 概览

一次生成（一个 job）是服务端的持久事实，与任何连接无关。这来自三方解耦：客户端↔服务端的 SSE 链路和服务端↔服务商的模型流链路，各自只与作业耦合，彼此不耦合（决策 1）。客户端断了，运行器照常拉着引擎跑，用户带游标重连、接到任意一台实例都能接着看；服务商断了，引擎抛错，作业走异常状态流——首片前透明重试，首片后落 `interrupted`——`reason` 与 `errorCode` 写进作业与终态事件，无论客户端在不在线。HTTP 负责入队、取消、重试；SSE 只是一个可挂载、可卸载的视图。

```mermaid
flowchart LR
    CLI[CLI / useAgentStream] -- start · cancel · retry --> JC[JobController]
    CLI -- SSE activate --> JS[JobStreamer]
    JC --> CS[ConversationService]
    SCH[JobScheduler] --> CS
    SCH -- start(job) --> RUN[JobRunner]
    RUN -- 拉事件 --> ENG[AgentRunExecutor · ReactLoop]
    ENG -. chat .-> LLM[模型服务商]
    RUN -- 工件落库 --> PG[(Postgres jobs · conversation_events)]
    RUN -- XADD --> RS[(Redis Stream job:id:events)]
    RS -- 阻塞读 --> JS
    JS -- 帧 --> CLI
    WD[JobWatchdog] --> PG
    CTL[JobControl] -- cancel --> ENG
    CTL -. pub/sub 控制通道 .-> CTL
```

**分工**

| 模块            | 拥有                                                                                             | 不管                   |
| --------------- | ------------------------------------------------------------------------------------------------ | ---------------------- |
| `conversation/` | 会话、事件日志（历史）、`jobs` 记录；turn 的建立 / 认领 / 重试 / 取消 / 终态事务                 | 怎么执行、怎么传输     |
| `agent/`        | 纯引擎（AgentRun + 工具 + hooks），经 `AGENT_ENGINE` 端口对外                                    | 持久化、传输、会话簿记 |
| `job/`          | 调度、运行、看门狗、控制面（取消 / HITL）、流端点；队列深度等进程健康值在 `shared/job-health.ts` | 业务规则               |

依赖方向：`job → conversation, agent`；`conversation` 不依赖 `agent` / `job`；`agent` 不依赖 `conversation`。

**存储：两张事实表 + 一条易失流**

| 存储                              | 角色                                                                                 |
| --------------------------------- | ------------------------------------------------------------------------------------ |
| `conversation_events`（Postgres） | 历史，append-only。消息气泡、LLM 上下文、压缩、用量全是它的读时投影                  |
| `jobs`（Postgres）                | 作业记录：状态机、归属（租约）、attempt、幂等键、排队中的用户消息（`payload`）       |
| `job:{id}:events`（Redis Stream） | 在途作业的可续传视图。条目 id 即 `seq`（单调）；终态后 24h 过期。事实源仍是 Postgres |

丢 Redis 只影响在途作业的可续传性（按 interrupted 处理），已落库的内容不受影响。

**不变量**

| #   | 不变量                    | 机制                                                                                        |
| --- | ------------------------- | ------------------------------------------------------------------------------------------- |
| I1  | 已完成内容永不丢          | 轮次事实实时落事件日志；终态时"终稿或半截 + 状态 + `turn_ended`"单事务入库                  |
| I2  | 同一用户消息不重复        | `jobs(conversationId, clientRequestId)` 部分唯一索引；命中即返回既有 turn                   |
| I3  | 状态不可逆                | 一切迁移是带守卫的 `UPDATE … WHERE status = …`，0 行即拒绝；终态仅能来自 `running`          |
| I4  | 同一 attempt 至多重派一次 | 首片后不自动重试（首片前仅一层有界透明重试，见 §6）；记录上游 responseId；重试 = 新 attempt |
| I5  | 续传不丢不重              | 客户端回传最后处理到的 `seq`；游标早于流头 / 流已过期 → `resync`                            |
| I6  | 无永久脏流                | 流 `MAXLEN ~20000` + 终态后 `EXPIRE`；看门狗把租约过期的 `running` 收敛                     |
| I7  | 快照与流不重叠            | 进行中 turn 的 assistant 侧只走流；快照里只有已终态内容 + 在途 user 气泡 + 排队 user 气泡   |
| I8  | 日志严格按轮次连续        | 一个轮次的全部行（`user_input` → 产出 → `turn_ended`）在日志里相邻                          |

I8 是其余读侧逻辑（气泡投影、LLM 上下文、折叠、rewind）都按位置分组的前提，由此派生三条纪律：

- 排队中的消息不是历史：发消息只建 `pending` 作业（消息存 `payload`），认领时才写 `user_input`。
- 只有最新轮次可重试，且会话里不能有活跃作业：新 attempt 的产出追加在日志末尾，旧轮次原地重试会被排到后面的轮次之后。
- rewind 清掉被删 turn 的作业行 + 尚未开始的排队作业（同事务，同一把会话 advisory lock）。

## 2. 决策与取舍

### 决策 1：三方解耦——客户端链路与服务商链路都只与作业耦合，彼此不耦合

- **备选**：SSE 连接代理模型流——连接本身去调服务商、把分片原样转发（最直接的做法）；或生成绑在 HTTP 请求上。
- **为什么选它**：绑在一起时任何一条链路断都会杀掉另一条——用户断一下线生成被中止、钱白花；服务商抖一下界面报错、已生成内容丢失。解耦后：客户端断开不中断生成，作业跑到终态；服务商故障走异常状态流（§7），结果与原因进作业与对话记录，不依赖客户端在线；重连、幂等、取消、排队、多端登录都由此推出（spec §1）。代价是作业表、租约、看门狗一整套机制。
- **何时重新考虑**：无——这是脊柱本身。

### 决策 2：事实源是 Postgres 两张表，Redis 流只是可续传视图

- **备选**：以流为事实源（事件只写 Redis，读侧回放流）。
- **为什么选它**：流有上限、会过期，不能承载"已完成内容永不丢"（I1）；丢 Redis 只降级可续传性，不丢内容。
- **何时重新考虑**：无。

### 决策 3：同一会话至多一个 running，其余 FIFO 排队

- **备选**：同会话并行多轮。
- **为什么选它**：I8——轮次的行必须相邻，并行会让两轮的产出交错；并行子任务交给子 agent，不交给多轮。
- **何时重新考虑**：spec §2 的条件。

### 决策 4：首片后不自动重试；全链路只保留一层透明重试

- **备选**：SDK 内部重试 + 应用层重试多层叠加；首片后也自动重发。
- **为什么选它**：重发只会重复产出、重复花钱；多层重试策略相乘不可预测。SDK 内部重试在 provider 里关闭。透明的门槛是"这次请求在我们这边等于没发生过"（详见 §6）。
- **何时重新考虑**：无（"不要再加自动重试层"）。

### 决策 5：中断保留半截文本，取消不留

- **备选**：两者都保留 / 都不保留。
- **为什么选它**（推断，待负责人确认）：中断是基础设施的错，半截对用户有价值，重画后还能看到；取消是用户的意图，保留反而违背意图。
- **何时重新考虑**：用户反馈取消后想看到已生成部分。

### 决策 6：租约心跳 + 看门狗收敛，不靠进程退出钩子

- **备选**：`SIGTERM` / `beforeExit` 钩子写终态。
- **为什么选它**：kill -9 没有钩子；租约到期不续就是"已死"的可靠信号，每个实例都在跑看门狗，收敛是带条件的更新、只会发生一次。
- **何时重新考虑**：无。

### 决策 7：终态只能从 running 写一次，三方竞争谁先写成谁算

- **备选**：加分布式锁串行化终态写入。
- **为什么选它**：带守卫的 `UPDATE … WHERE status = 'running'` 本身就是原子仲裁，0 行即"已被别人收敛"，运行器、取消、看门狗三方都不需要额外的锁。
- **何时重新考虑**：无。

### 决策 8：空闲连接 10 分钟回收，客户端转轮询

- **备选**：连接常持。
- **为什么选它**：每条连接独占一条阻塞读连接，没有在途作业的连接不值得长期持有。
- **何时重新考虑**： Redis 阻塞读不再是瓶颈时。

### 决策 9：流 `MAXLEN ~20000` + 终态后 24h 过期

- **备选**：流永久保留 / 无上限。
- **为什么选它**：I6 无永久脏流；超出后的续传损失由 `resync` 兜底，事实不丢（I1）。
- **何时重新考虑**：见 §9——两个数值没有记录依据。

### 决策 10：控制面经 Redis pub/sub 路由到持有者实例

- **备选**：只写 `cancelRequested`，让运行器每步轮询。
- **为什么选它**：取消要及时中止在途的模型流、工具子进程、用户输入等待；通知即时，无人应答再由看门狗按 `cancelRequested` 收敛兜底。
- **何时重新考虑**：无。

## 3. 代码地图

| 位置                                                                                  | 职责                                                                                                                              |
| ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `src/server/modules/job/job.controller.ts`                                            | HTTP 面：start / cancel / retry / session / activate                                                                              |
| `src/server/modules/job/domain/job-policy.ts`                                         | `jobPolicy`：全部时限与容量参数的唯一出处（租约、心跳、清扫、看门狗、并发、认领批量、流保留与长度、空闲回收、停机宽限）           |
| `src/server/modules/job/application/job-scheduler.ts`                                 | `JobScheduler`：入队信号即时触发 + 1s 清扫兜底；认领后启动运行器                                                                  |
| `src/server/modules/job/application/job-runner.ts`                                    | `JobRunner`：驱动引擎、事件分流（落库工件名单 `PERSISTED_EVENT_TYPES` 在 `shared/types/events.ts`，与执行器共用一份）、心跳、收尾 |
| `src/server/modules/job/application/job-streamer.ts`                                  | `JobStreamer`：SSE 观众，回放 + 尾随 + resync + 空闲回收                                                                          |
| `src/server/modules/job/application/job-watchdog.ts`                                  | `JobWatchdog`：5s 清扫过期租约并收敛                                                                                              |
| `src/server/modules/job/application/job-control.ts`                                   | `JobControl`：取消 / HITL 提交路由到持有者                                                                                        |
| `src/server/modules/job/domain/port/job-stream.port.ts`                               | `JobStreamStore`：Redis Stream 读写                                                                                               |
| `src/server/modules/job/domain/port/job-channels.port.ts`                             | `JobChannels`：通知与控制消息（单实例内存，多实例 Redis 发布订阅）                                                                |
| `src/server/modules/conversation/application/service/conversation.service.ts`         | `startTurn` / `claimJob` / `finalizeTurn` / `cancelActive` / `recordTerminal` / `retry` / `ownsJob`——所有事务都在这里             |
| `src/server/modules/agent/application/service/agent-run-executor.ts`、`react-loop.ts` | 引擎：`launch` 换回事件流，被拉取才执行；规则见 tools / context 的技术方案                                                        |
| `src/server/infrastructure/llm/llm-retry.ts`                                          | 唯一一层透明重试                                                                                                                  |
| `src/shared/entities/Job.ts`、`src/shared/dto/controller/chat.dto.ts`                 | 作业实体与接口 DTO                                                                                                                |

**约定**

- 输入形状校验（必填 / 类型 / 格式）在 DTO / schema 边界；依赖当前状态的不变量（归属、"运行中不能截断"、"只有最新轮次可重试"）在应用服务方法 / 仓储的守卫 SQL 里，不散落在控制器。
- 一条规则如果换个入口（定时任务、别的用例）也成立，它就该是某个服务方法或仓储方法，而不是某条 HTTP 路径里的私有逻辑。
- 改状态只走带守卫的 UPDATE，读返回值（0 行 = 已被别人处理），不要先读后写。
- 动事件日志前想 I8：任何"往日志中间插一行"或"给旧轮次追加产出"的做法都会破坏轮次连续。
- 新增终态路径必须同时做三件事：状态迁移、事件日志（半截 + `turn_ended`）、流尾的终态事件。
- 不要再加自动重试层。

## 4. 数据模型

**jobs**

| 字段                               | 类型                        | 说明                                                                                                                                                                   |
| ---------------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| id                                 | varchar(16) PK              | `job_` 前缀，应用层生成                                                                                                                                                |
| conversationId                     | varchar(16)                 |                                                                                                                                                                        |
| turnId                             | varchar(16)                 | 轮次锚 = `user_input` 事件 id，认领时才落日志。迁移 006 的文件声明了到 `conversation_events` 的外键，但实际库里没有这条约束（§9）——以库为准：无外键，rewind 显式删 job |
| payload                            | jsonb null                  | 排队中的用户消息；认领后可清                                                                                                                                           |
| attempt                            | int，默认 1                 | 重试 = 新 attempt                                                                                                                                                      |
| status                             | varchar(16)，默认 `pending` | `pending` / `running` / `completed` / `failed` / `interrupted` / `cancelled`                                                                                           |
| reason                             | text null                   | 取消 / 失败原因                                                                                                                                                        |
| owner                              | varchar(64) null            | 持有者实例                                                                                                                                                             |
| leaseExpiresAt                     | timestamp null              | 租约到期；心跳每 3s 续到 now + 10s                                                                                                                                     |
| cancelRequested                    | boolean，默认 false         | 运行中被请求取消的标记                                                                                                                                                 |
| clientRequestId                    | varchar(64) null            | 幂等键                                                                                                                                                                 |
| ttftMs / traceId                   | int null / varchar(64) null | 首片耗时；创建它的请求的追踪标识，另一实例认领后凭它接链路（用量在运行记录里，见可观测性）                                                                             |
| upstreamResponseId                 | varchar(128) null           | 上游 responseId（I4）                                                                                                                                                  |
| errorCode                          | varchar(32) null            |                                                                                                                                                                        |
| createdAt / startedAt / finishedAt | timestamp                   | 全部由应用层给值（应用时钟）——库的 `now()` 是库时钟，与应用给的时间差一个时区                                                                                          |

索引（迁移 006 与 010 建，实体只声明形状）：`idx_jobs_one_running_per_conv`（`conversationId` 唯一，`WHERE status = 'running'`）、`idx_jobs_client_request`（`conversationId, clientRequestId` 唯一，`WHERE clientRequestId IS NOT NULL`）、`idx_jobs_pending`（`conversationId, createdAt`，`WHERE status = 'pending'`）、`idx_jobs_turn`（`turnId, attempt`）、`idx_jobs_conversation`（`conversationId`，会话级查找与删会话级联）、`idx_jobs_one_active_per_turn`（`turnId` 唯一，`WHERE status IN ('pending', 'running')`——并发重试在库层撞车）。

**conversation_events 中属于脊柱的行**：`user_input`（认领时写，id = turnId）、`assistant_output`（终稿）、`assistant_partial`（半截）、`turn_ended`（终态标记）。其余行见 context 的技术方案。

**job:{id}:events**：条目 id 即 `seq`；`MAXLEN ~20000`；终态后 `EXPIRE` 24h；终态事件必为最后一条。

**关键查询**

**Q1：认领**（服务 §5 场景 A 第 6 步）— 走 `idx_jobs_pending`；一个事务内持会话 advisory lock

```sql
UPDATE jobs SET status = 'running', owner = $instance, "leaseExpiresAt" = $lease_until, "startedAt" = $app_now
WHERE id = $job AND status = 'pending'
  AND NOT EXISTS (SELECT 1 FROM jobs WHERE "conversationId" = $cid AND status = 'running')
RETURNING *;   -- 0 行 = 被别的实例拿走 / 会话已有 running
```

**Q2：终态**（场景 A 第 8 步、场景 C）— 只从 `running` 写

```sql
UPDATE jobs SET status = $terminal, "finishedAt" = $app_now, reason = $reason
WHERE id = $job AND status = 'running';
-- 同事务：INSERT assistant_partial（有半截时）、INSERT turn_ended
```

**Q3：看门狗收敛**（场景 C 第 3 步）

```sql
UPDATE jobs SET status = CASE WHEN "cancelRequested" THEN 'cancelled' ELSE 'interrupted' END, "finishedAt" = $app_now
WHERE status = 'running' AND "leaseExpiresAt" < now()
RETURNING *;   -- 每实例都在跑；谁先到谁处理
```

## 5. 核心流程

**状态机**（技术口径；业务口径见 spec §4.1）

```mermaid
stateDiagram-v2
    state "pending" as Pending
    state "running" as Running
    state "completed" as Completed
    state "failed" as Failed
    state "interrupted" as Interrupted
    state "cancelled" as Cancelled
    [*] --> Pending: startTurn INSERT
    Pending --> Running: JobScheduler / claimJob 守卫 UPDATE + 会话锁 + 写 user_input
    Pending --> Cancelled: cancelActive / 同事务
    Running --> Completed: JobRunner finalizeTurn / WHERE status = running
    Running --> Failed: JobRunner finalizeTurn / 确定性错误
    Running --> Cancelled: cancelRequested 后运行器 finalizeTurn
    Running --> Cancelled: JobWatchdog / 租约过期且 cancelRequested
    Running --> Interrupted: JobWatchdog / 租约过期
```

**事件的去向**——引擎产出的事件分两类，运行器是分岔口

| 事件                                                                                                                               | Postgres                              | 作业流（Redis Stream） |
| ---------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- | ---------------------- |
| `round` / `observation` / `resource` / `compact`：落库工件                                                                         | 写 `conversation_events`              | 不进                   |
| `start`、`tool_call`、`tool_progress`、`tool_result`、`text_chunk`、`thought`、`context_compacted`、`loop_usage`、`upstream_retry` | 不写                                  | 进                     |
| 终态：`final` / `cancelled` / `error` / `interrupted`                                                                              | 先由一个事务写 `jobs` 与 `turn_ended` | 进，而且是最后一条     |

画图约定见 CLAUDE.md「Design docs」。

### 场景 A：冷启动对话——从 CLI 启动到第一条消息回答完毕

后端地址与账号来自环境变量 `LANGVIS_SERVER_URL`、`LANGVIS_EMAIL` / `LANGVIS_PASSWORD`。整条链路分八个阶段，每个阶段一张图。会话本身的规则（归属、工作目录绑定、快照投影）见 conversation 的技术方案。

**A1 登录校验**——CLI 启动后先确认后端会话。已登录的直接通过，没登录的用环境变量里的账号密码登一次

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

要点：登录、绑定会话、历史回放这三步里任何一处失败，终端上都显示成 `langvis: login required (原因)`，括号里才是真实原因。后端连不上时括号里是 `fetch failed`，先查 `LANGVIS_SERVER_URL` 和网络。服务端托管的终端不读写本地文件：宿主用 `LANGVIS_SESSION_COOKIE` 注入会话。

**A2 绑定会话**——把当前目录对应到一个会话。同一个目录再次启动，接上的是之前那个会话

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

要点：会话的工作目录就是 CLI 的当前目录，之后的工具都在这里执行。新会话先用占位名 `New chat`，首条消息发出后改成消息摘要。模型与技能的预热必须等完成：Config 构造时会快照模型定义，缓存没就绪 `/model` 对话框是空的。

**A3 历史回放**——接上已有会话时拉一次消息快照，界面挂载后重放。新会话跳过这一步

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

要点：只对会话本人开放——别人的会话和不存在回同一个 404。历史只读事件日志，不看模型看到的视图：压缩之后模型看到的是摘要，气泡仍然是完整的问答。排队中的消息还没进日志，快照从作业表里补上，带 `pending` 状态。断线重连要求重画时走的也是这个接口（场景 B3）。

**A4 挂流**——界面连上会话的事件流；控制器只做准入，帧由流端点直接写回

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

要点：响应头 `X-Accel-Buffering: no` 是给反向代理看的，否则增量帧会被攒包。快照与流不重叠（I7）：进行中那一轮的回答只从流上来。空闲满 10 分钟连接回收（场景 B 第 5 节）。

**A5 发送**——接口只入队就返回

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

要点：`clientRequestId` 是幂等键，命中时返回原 `jobId`、`deduped` 为 true，也不再发 `queued`。`kick()` 催调度器立刻扫一轮，新消息不必等到下一个整秒。返回的 `messageId` 就是这一轮的 id。

**A6 认领与启动**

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

要点：用户输入行等作业被认领时才写进事件日志，日志始终按轮次连续（I8）。认领失败说明作业被别的实例拿走、或同一会话已有作业在跑，调度器跳过它继续。每个实例的调度器都在认领，认领是一次带条件的更新，同一个作业只会被拿走一次。

**A7 流式回答**——运行器驱动引擎，是拉不是推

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

要点：`launch` 只换回一个事件流，引擎在第一次被拉取时才真正开始跑；`start` 是它吐出的第一个事件，不是对运行器的调用。引擎产出的事件一律先到运行器，由它决定落库还是写作业流；CLI 读不到 Redis Stream。视图开头的两条 system 在会话内不变，服务商对开头部分的前缀缓存每一步都能命中。视图越过阈值时先压缩（见 context 的技术方案）。`text_chunk` 只进流、不落库，运行器攒在内存里，终态时才随事务落库。

**A8 落库与收尾**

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

要点：终态只能从 `running` 写一次；更新没成功说明看门狗或取消已经收敛过，运行器到此为止，不再发流事件。`final` 一定是作业流上的最后一条，之后的重连最多补到它。用量帧和 `job_ended` 走会话通道（通知），`final` 走作业流（事件本身），两条路互不影响。

### 场景 B：重连

SSE 连接断开之后，CLI 带着游标重新挂流。断开的来源有三种：网络抖动、服务重启、服务端回收空闲连接。

**B1 重连握手**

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

要点：`connected` 只在第一次建连时触发界面的 onOpen，重连不重复。游标是客户端已处理的最后一条事件的 `seq`，开区间：服务端从它之后补发，不丢不重。

**B2 游标有效：从断点续传**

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

要点：终态一旦送达，客户端主动作废游标，连接回到空闲，之后重连不带游标。作业流在 Redis 里，不在进程内存里，重连到任意一台实例都能续。

**B3 游标失效与重画**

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

要点：两种情况补不回来——Redis Stream 有上限，旧条目被裁剪；或那个作业的流已过期（终态后 24h）。重画期间到达的帧先压着，快照画完再处理，在途作业从头回放的内容不会和快照叠在一起。「流已过期」还包括作业不存在、或不属于这个会话。快照里在途轮次只有提问，回答由回放的帧补上。

**B4 刚结束的作业**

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

要点：已终态的作业不会再有终态事件来清场，所以挂流时要先打上「读完即回空闲」的标记。流过期之后再重连，走 B3 的「流已过期」。

**B5 空闲回收与轮询**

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

要点：没有在途作业的连接不值得长期持有——每条连接独占一条阻塞读连接。

**挂流时的五种情况**

| 挂流时       | 游标                     | 服务端                               | 客户端       | 对应 |
| ------------ | ------------------------ | ------------------------------------ | ------------ | ---- |
| 有在途作业   | 有效，不低于流头         | 从游标之后补发                       | 接着画       | B2   |
| 有在途作业   | 低于流头                 | `resync`，从流头回放                 | 重画后接回放 | B3   |
| 没有在途作业 | 指向刚结束的作业，流还在 | 补完尾巴后回空闲                     | 收到终态     | B4   |
| 没有在途作业 | 流已过期                 | `resync`                             | 按快照重画   | B3   |
| 任意         | 没带游标                 | 有在途作业就从它的流头回放，否则空闲 | 直接看       | B1   |

流里的条目属于某个作业；换了一个作业，游标作废，从头发。

### 场景 C：取消

用户在 CLI 按 Esc，或网页端调用取消接口。同一个接口覆盖作业生命周期的各个时间点，接口总是返回成功，重复取消没有副作用。

**C1 取消请求落库**——所有取消都从这里进来；数据库先落下取消意图，接口就返回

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

要点：已终态、或根本没有作业时也返回 201，什么都不会改。排队中的消息取消后不留痕迹：没进日志，也不发流事件；已经进日志的轮次只能整轮截断（rewind），那是另一条链路。运行中的作业分两步：先落取消意图，再通知执行侧；两步之间它可能自己跑完了，终态只能写一次，谁先写成谁算。

**C2 通知持有者并中止**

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

要点：中止是一个信号，同时打断三件事——等模型、等工具、等人；已经写进日志的行不动。子 agent 跟着父作业取消：父 run 的中止信号传给每个子 run。通知发出后没人接（持有者刚死），作业带着取消标记等看门狗来收。

**C3 持有者已死：看门狗收敛**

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

要点：持有者的心跳停了（崩溃、失联、被杀），租约到期；有没有取消请求都走这里。每个实例都在跑看门狗，收敛是一次带条件的更新，谁先到谁处理，只会发生一次。收敛成 `cancelled` 时不留半截文本；`interrupted` 才从流里捞出半截文本落库，重画后还能看到。运行器如果还活着但丢了租约（心跳更新失败），它会自己停手，收尾交给看门狗。

**C4 收尾**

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

要点：更新没成功（看门狗已经收敛过）时运行器到此为止，终态和流尾由收敛方负责。完成与失败的收尾是同一个函数，只是终态和流上的最后一条不同。

**各时间点的效果**

| 取消时作业处在     | 数据库                                        | 流上                            | 用户看到                           |
| ------------------ | --------------------------------------------- | ------------------------------- | ---------------------------------- |
| 排队中，未被认领   | 直接 `cancelled`                              | 没有事件                        | 这条提问从列表里消失               |
| 运行中，持有者活着 | `cancelRequested`，随后由运行器写 `cancelled` | 终态事件 `cancelled` 是最后一条 | 半截回答保留，标为已取消           |
| 运行中，持有者已死 | `cancelRequested`，由看门狗写 `cancelled`     | 看门狗补终态                    | 半截回答不落库，重画后只剩取消原因 |
| 等待用户输入       | 同运行中                                      | 表单不再等待，随后 `cancelled`  | 表单作废                           |
| 已终态             | 不变                                          | 不变                            | 无                                 |

最新一轮可以重试，不论上一次是完成、失败还是取消。重试是同一轮的新一次尝试，只能追加在日志末尾。

## 6. 异步与定时任务

| 任务            | 触发                                   | 幂等键                        | 重试                                 | 死信                 |
| --------------- | -------------------------------------- | ----------------------------- | ------------------------------------ | -------------------- |
| 认领清扫        | 入队信号即时 + 每 1s 兜底              | 带守卫的 UPDATE               | 失败即跳过                           | 无——作业留在 pending |
| 租约心跳        | 运行中每 3s，续到 now + 10s            | —                             | 续租失败（0 行）= 租约已丢，立即停手 | 看门狗               |
| 看门狗          | 每 5s                                  | 带守卫的 UPDATE，谁先到谁处理 | —                                    | —                    |
| SSE 保活 / 回收 | ping 每 20s；空闲 10 分钟 `idle_close` | —                             | —                                    | 客户端转轮询         |
| 作业流          | 终态后 `EXPIRE` 24h；`MAXLEN ~20000`   | —                             | —                                    | 游标失效 → `resync`  |

**上游透明重试**——全链路只有一层自动重试（`infrastructure/llm/llm-retry.ts`）；SDK 内部重试在 provider 里关闭，免得两层策略相乘。

- 透明的门槛：这次请求在我们这边等于没发生过——流式调用尚无首片、非流式调用结果原子，重发不可能重复产出。首片之后的失败一律不重试：落 `interrupted`，由人 `/retry`（I4）。
- 只重试瞬时失败：连接失败（请求没送到 / 被重置）、408、429、5xx，以及上游明说 `x-should-retry: true`。至多 3 次，退避 1s / 2s / 4s，遵守 `Retry-After` 但单次等待封顶 5s。
- 不重试：超时、其余 4xx、`x-should-retry: false`、调用方已放弃。超时等多久只由 `LLM_REQUEST_TIMEOUT_MS` 决定——它是"到响应头"的期限，不限制生成本身能跑多久（深度思考不受影响）；重发只会把这笔钱再花一次。
- 可见：每次重发先往作业流里放一条 `upstream_retry{attempt, max, code, delayMs}`（经 react-loop 透传，客户端可据此提示"上游重连 2/3"），再写一条带模型 / provider 的 warn 日志（重试次数随模型调用进运行记录）。

## 7. 非功能性设计

**一致性与并发**

- 事务边界：认领（会话锁 + `pending → running` + 写 `user_input`）一个事务；终态（状态 + 半截 + `turn_ended`）一个事务；取消排队作业一个事务；重试与终态收尾也持同一把会话 advisory lock（`8f347ed0` 补的）。跨服务写没有。
- 并发控制：一切状态迁移是带守卫的 UPDATE，0 行即拒绝；`idx_jobs_one_running_per_conv` 部分唯一索引兜住"每会话至多一个 running"；多实例认领、看门狗收敛、运行器与取消竞争终态，都靠同一把守卫仲裁。
- 读写：单库，无读写分离。

**可用性**

- 异常状态流（服务商链路断开）：引擎抛错 → `JobRunner` 用 `classifyError` 归类——基础设施类错误码（连接中断 / 超时 / 限流）落 `interrupted`，其余落 `failed`；`reason` 与 `errorCode` 写进作业行与终态事件；运行器没等到终态事件就结束 → `interrupted`（`run ended without a terminal event`）。首片前的瞬时失败由 §6 的透明重试消化，经 `upstream_retry` 帧可见。
- 停机：优雅停机走 `JobRunner.shutdown` → `engine.cancel`，运行中作业按 `cancelled` 收尾（原因注明停机，可重试）；kill -9 → 看门狗按租约过期收敛为 `interrupted`。排队中的作业不受停机影响，重启后继续认领。
- 多实例任一实例服务任一连接；同一会话的多条 SSE 连接各自独立，取消与 `job_ended` 经会话通道广播到所有观众。
- 丢 Redis → 在途作业按 `interrupted` 收敛，已落库内容不受影响；半截 JSON → `interrupted`，进程不崩；`X-Accel-Buffering: no` 防反向代理攒包。

**安全**：按会话或作业寻址的接口都校验归属，不是本人的与不存在回同一个响应；认证由全局 `AuthGuard` 完成，会话 cookie 一个请求只查一次库。

**性能**：认领即时（`kick()`），不等下一整秒；每条 SSE 连接独占一条阻塞读——这是空闲回收的理由。

## 8. 测试范围

- **必须覆盖**（已有）：

| 场景                          | 测试                                                                                                            |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------- |
| 生成中途 `kill -9`            | `tests/multi/job-spine.test.ts`（幸存实例看门狗收敛，半截保留，`/retry` 可用）                                  |
| 断网后重连，不丢不重          | `tests/e2e/jobs.flow.test.ts`（带 `sinceSeq` 重连，事件并集无重无漏）                                           |
| 重连到另一实例                | `tests/multi/job-spine.test.ts`（A 跑作业，B 挂流 / 取消）                                                      |
| 连发多条 / 重复发送           | `tests/e2e/jobs.flow.test.ts`（FIFO 排队；同 `clientRequestId` 只一条）                                         |
| 上游挂死（不重发）/ 半截 JSON | `tests/e2e/jobs.upstream-faults.test.ts`（→ interrupted，进程不崩）                                             |
| 首片前上游 5xx                | `tests/e2e/jobs.upstream-faults.test.ts`（透明重试，`upstream_retry` 进流）                                     |
| 主动取消                      | `tests/e2e/jobs.flow.test.ts`（→ cancelled，重复取消幂等）                                                      |
| 越权（续传 / 查询 / 读历史）  | `tests/e2e/jobs.flow.test.ts`（他人会话一律 404）                                                               |
| 越权读历史 / 替别人答表单     | `tests/server/controller/{ConversationController,HumanInputController}.test.ts`、`conversation.service.test.ts` |
| 状态机 / 认领 / 看门狗守卫    | `tests/e2e/jobs.repository.test.ts`（真库）                                                                     |
| 流端点连接语义                | `tests/server/modules/job/application/job-streamer.test.ts`                                                     |

`make test-e2e` / `make test-multi` 需要 PG + Redis；多实例用例会拉起真实的 server 子进程。

- **不测与原因**：上游透明重试的退避时长——依赖真实时间，单测只断言次数与事件。

## 9. 风险与待确认

- **数值有了出处，仍没有校准依据**：全部时限与容量参数集中在 `domain/job-policy.ts`（`jobPolicy`），每个带用途注释；但取值仍是经验值——空闲回收 10 分钟、流 24h 过期、`MAXLEN 20000`、心跳 3s / 租约 10s / 看门狗 5s。可观测落地后用真实作业的时长与失败分布校准（spec §7）。
- **`jobs.turnId` 无外键**：认领时才落日志所以无法加外键，rewind 必须显式删 job；漏删会留下指向不存在轮次的作业。
- **Redis 丢失期间在途作业全部落 `interrupted`**：接受，但多实例下会同时触发一波收敛。
- **服务商流中途挂死不设上限（已定，spec §2）**：`LLM_REQUEST_TIMEOUT_MS`（默认 120s）在流式请求里只覆盖到响应头；之后分片不再来的作业会一直心跳，直到用户取消或服务停机按取消收尾——长任务可能跑数小时，无法与挂死区分。能区分两者的可靠信号出现时重新考虑。
- **多端同时在线依赖 better-auth 允许同一账号多会话**：未见显式配置，按默认允许写（spec §4.3）。
