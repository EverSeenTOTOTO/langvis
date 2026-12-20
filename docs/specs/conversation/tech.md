# 会话 · 技术方案

> 负责人：EverSeen　更新：2026-12-20
> 对应需求：[spec.md](spec.md)
> 分层：接口契约 → [tech.api.md](tech.api.md)；无客户端代码（CLI 在 langvis-cli，网页端无会话列表界面）

## 1. 概览

conversation 限界上下文拥有会话、事件日志（历史）、`jobs` 记录，以及 turn 的建立 / 认领 / 重试 / 取消 / 终态事务（后四项的规则归 jobs 的技术方案）。本文只写会话本身：创建与工作目录绑定、归属、快照投影、回退。

```mermaid
flowchart LR
    CLI[CLI / 网页端] --> CC[ConversationController]
    CC --> CS[ConversationService]
    CS --> REPO[ConversationRepository]
    CS --> WS[WorkspaceService<br/>临时目录 · 归档目录]
    CS --> PG[(conversations · conversation_events · jobs)]
    CS -- findRecentByConversation → projectBubbles / projectTurns --> BUB[气泡快照 / 轮次列表<br/>最近 50 轮]
    EMAIL[EmailService.archiveToConversation] --> CS
```

**不变量**

- 日志严格按轮次连续（jobs 的 I8）：回退删记录必须同事务删掉被删轮次的作业行与尚未开始的排队作业，持同一把会话 advisory lock。
- 归属统一在 `requireConversation(id, userId)` / 仓储的 `findById(id, userId)` 过滤：不存在与非本人统一 NotFound，不泄漏存在性。
- 气泡是只读模型的投影：`projectBubbles` 读最近 50 轮的记录（`findRecentByConversation`），不受 summary 行影响；在途轮次只出 user 气泡（I7）。
- 回退不动文件；有 running 作业时拒绝（`RunInFlightError`）。
- 会话的工作目录在创建时定下：CLI 传 cwd，网页端 `WorkspaceService.generateEphemeralPath()`，邮件归档会话统一用 `archiveDirectory()`（`<工作区根>/email-archive`）。

## 2. 决策与取舍

### 决策 1：会话绑定工作目录，`idx_conversations_user_workspace (userId, workspacePath)`

- **备选**：全局会话列表，用户手动选择工作目录。
- **为什么选它**：工具在一个明确目录里执行，同目录重进接上同一会话（时序见 §5.1 与 [终端桥接](../cli-bridge/tech.md) 场景 A）——这是 CLI 的核心体验；按 `(userId, workspacePath)` 建索引让"这个目录的会话"一次查到。
- **何时重新考虑**：网页端成为主入口时。

### 决策 2：历史只读事件日志，气泡是读时投影

- **备选**：单独维护一份消息表（messages + agent_runs）。
- **为什么选它**：单表 append-only 的事件日志是唯一事实源；气泡、模型视图、用量、压缩全是它的读时投影，没有第二份副本要对账。
- **何时重新考虑**：无。

### 决策 3：回退 = 整段截断 + 删作业行，一个事务，不动文件

- **备选**：软删除标记；只删记录不动作业；文件也回滚。
- **为什么选它**：I8 要求轮次的行相邻，从某条提问起整段截断是唯一不破坏连续性的回退方式；作业行若不删会留下指向不存在轮次的作业（库里 `jobs.turnId` 没有外键——迁移文件声明了但实际未建，见 jobs 的技术方案 §9）；文件回滚交给 git，系统不复制版本控制。
- **何时重新考虑**：无。

### 决策 4：归属不符回 404，不回 403

- **备选**：403 Forbidden 表示"存在但无权"。
- **为什么选它**：403 会泄漏别人的会话是否存在；统一 404 让探测与误判得到同样的响应。归属校验集中在 `requireConversation`，不散落在各控制器。
- **何时重新考虑**：无。

### 决策 5：不做归档 saga / CQRS，邮件归档直接建会话起 turn

- **备选**：`EmailArchivalProcess` 编排器 + `CreateConversationCommand` 经命令总线。
- **为什么选它**：生成已是持久作业，邮件归档"建会话 → 起 turn"两步由 `EmailService` 直接调 conversation 的应用服务完成，不需要命名 saga 来承载多步业务目标。saga 的判据保留：纯投影/反应留编舞，承载多步业务目标的流程才有命名 saga——本仓目前没有够格的流程。
- **何时重新考虑**：出现跨三个以上 BC、需要补偿的长流程时。

### 决策 6：不设分组，一个目录就是一个集合

- **备选**：保留分组的数据模型与接口，只在系统内部当标签用。
- **为什么选它**：网页端终端化后分组树没有入口，CLI 以工作目录组织会话——同目录的会话天然是一个集合；分组仅剩的用法（邮件归档会话归入 `Email Archive`）由归档目录承载。表、`groupId`/`order` 列、分组接口与 DTO 均不存在（迁移 `1788134400011-DropGroups`），少一张表、一个外键、一套无人调用的接口和每次建会话时"查找或创建 Ungrouped"的一跳。
- **何时重新考虑**：spec §2 的条件。

## 3. 代码地图

| 位置                                                                                          | 职责                                                                                                               |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `src/server/modules/conversation/conversation.controller.ts`                                  | 会话 HTTP 面：创建 / 按目录列 / 详情 / 更新 / 删除 / 回退 / 消息快照 / 轮次列表                                    |
| `src/server/modules/conversation/application/service/conversation.service.ts`                 | `create` / `update` / `listByWorkspace` / `getMessages` / `rewind` / `ownsJob`；turn 与作业事务也在这里（见 jobs） |
| `src/server/modules/conversation/infrastructure/persistence/conversation.repository.ts`       | TypeORM 仓储：会话 CRUD、`findById(id, userId)` 归属过滤                                                           |
| `src/server/modules/conversation/infrastructure/persistence/conversation-event.repository.ts` | 事件日志；`findRecentByConversation`：最近 50 轮窗口（第 N 新提问所在行起）                                        |
| `src/server/modules/conversation/contracts.ts`                                                | 端口与错误类型：`ConversationServicePort`、`ConversationNotFoundError`、`RunInFlightError`…                        |
| `src/server/modules/conversation/domain/errors.ts`                                            | 错误 → HTTP 状态映射（404 / 409）                                                                                  |
| `src/server/shared/context/assembler.ts`                                                      | `projectBubbles` / `projectTurns` 读模型                                                                           |
| `src/server/infrastructure/workspace/workspace.service.ts`                                    | `generateEphemeralPath()`：网页端临时目录；`archiveDirectory()`：邮件归档会话的固定目录                            |
| `src/shared/entities/Conversation.ts`、`ConversationEvent.ts`                                 | 实体；`idx_conversations_user_workspace`                                                                           |
| `src/shared/dto/controller/conversation.dto.ts`                                               | DTO 与 schema（`additionalProperties: false`：多传字段即 400）                                                     |

**约定**：会话 id `conv_`、事件 id `evt_`（`generateId`）；时间戳在应用层；输入形状校验在 DTO 边界，归属校验在服务方法 / 仓储。

## 4. 数据模型

**conversations**

| 字段          | 类型               | 说明                                                                                                        |
| ------------- | ------------------ | ----------------------------------------------------------------------------------------------------------- |
| id            | varchar(16) PK     | `conv_` 前缀                                                                                                |
| name          | varchar(255)       | 占位 `New chat`，首条消息后改摘要（客户端发起更新）                                                         |
| config        | json null          | 会话配置：模型、能力预设、授权模式、上下文选项、守卫阈值                                                    |
| userId        | uuid               | 归属                                                                                                        |
| workspacePath | varchar(1024) null | 工作目录                                                                                                    |
| source        | varchar(16)        | 会话来源 cli / web / email；任务类别的语义与消费归 [可观测性](../observability/spec.md) 名词表（迁移 0013） |
| createdAt     | timestamp          | 应用层给值（无库默认）                                                                                      |

索引：`idx_conversations_user_workspace (userId, workspacePath)`。

删除会话由外键级联到事件日志与作业行（`conversation_events`、`jobs` 对 `conversations` 都是 `ON DELETE CASCADE`）；运行中的作业随行消失后，运行器下一次心跳更新 0 行即停手。

**conversation_events**（历史，append-only）：`id`（`evt_`）、`conversationId`、`seq`、`type`、`payload`、`at`。行的类型见 context 与 jobs 的技术方案。

**关键查询**

- 按目录列会话：`WHERE userId = $1 AND workspacePath = $2`，走 `idx_conversations_user_workspace`。
- 归属读取：`findById(id, userId)` → `WHERE id = $1 AND userId = $2`，0 行即 404。
- 快照与轮次列表：`findRecentByConversation`——先取第 50 新 `user_input` 的 seq（`ORDER BY seq DESC OFFSET 49 LIMIT 1`，走 `idx_conversation_events_type`），再取 `seq ≥ 它` 的行（走 `idx_conversation_events_seq`）；不足 50 轮即全量。
- 回退：一个事务——会话 advisory lock → 拒绝 running → 找锚点 `user_input` → `deleteForRewind` 删被删轮次的作业 → `deleteFromSeq(anchor.seq)`。

## 5. 核心流程

进入会话的链路里，登录与历史回放的时序在 [终端桥接](../cli-bridge/tech.md) 场景 A，挂流在 jobs 的技术方案场景 A（A1）；会话本身的三个流程在这里。

### 5.1 新建会话——CLI

CLI 启动时按当前目录找会话；有则复用最新的一个，没有才建。

```mermaid
sequenceDiagram
    autonumber
    participant CLI as CLI<br/>initializeLangvis
    participant Client as LangvisClient
    participant API as ConversationController
    participant CS as ConversationService
    participant PG as Postgres<br/>conversations · conversation_events

    CLI->>Client: listConversationsByWorkspace(当前目录)
    Client->>API: GET /api/conversation/workspace?workspacePath=…
    API->>CS: listByWorkspace(工作目录, 当前用户)
    CS->>PG: 按索引 (userId, workspacePath) 查会话
    CS->>PG: statsForConversations：消息数与最后一条提问
    PG-->>CS: 会话 + 统计
    CS-->>API: conversations
    API-->>Client: conversations
    alt 这个目录已有会话
        Note over CLI: 复用最新的一个（首条消息后经 PUT 改摘要名）
    else 还没有
        CLI->>Client: createConversation('New chat', 当前目录)
        Client->>API: POST /api/conversation
        API->>CS: create({ name, config, workspacePath, source: 'cli' })
        CS->>PG: INSERT conversation
        PG-->>CS: 新会话
        CS-->>API: 新会话
        API-->>Client: 201
    end
    CLI->>Client: setLangvisConversation(会话id)
```

要点：会话的工作目录就是 CLI 的当前目录，之后的工具都在这里执行；归属用户取自会话 cookie，不从入参取。

### 5.2 新建会话——网页端与邮件归档

```mermaid
sequenceDiagram
    autonumber
    participant Web as 网页端
    participant ES as EmailService<br/>archiveToConversation
    participant API as ConversationController
    participant CS as ConversationService
    participant WS as WorkspaceService
    participant PG as Postgres

    Web->>API: POST /api/conversation（无 workspacePath）
    API->>CS: create({ name, config, source: 'web' })
    CS->>WS: generateEphemeralPath()
    WS-->>CS: 临时目录
    CS->>PG: INSERT conversation（临时目录）
    CS-->>API: 新会话
    API-->>Web: 201
    Note over ES: 邮件页点"归档"：不走 HTTP，直接调应用服务
    ES->>CS: create({ name: 归档邮件: 主题, config: 默认模型, workspacePath: archiveDirectory(), source: 'email' })
    CS->>WS: archiveDirectory()：<工作区根>/email-archive，不存在则建
    CS->>PG: INSERT conversation（归档目录）
    CS-->>ES: 新会话
    ES->>CS: startTurn（见 jobs）
```

要点：网页端会话没有目录，系统生成临时目录——工具只能在一个一次性目录里执行；邮件归档会话统一落在归档目录，在那个目录启动 CLI 就能列出全部归档会话——一个目录就是一个集合。

### 5.3 回退

```mermaid
sequenceDiagram
    autonumber
    participant CLI as CLI
    participant API as ConversationController<br/>POST /rewind/:messageId
    participant CS as ConversationService
    participant PG as Postgres<br/>conversation_events · jobs

    CLI->>API: POST /api/conversation/:id/rewind/:messageId
    API->>CS: rewind({ conversationId, userId, turnId })
    rect rgba(128, 128, 128, 0.15)
        CS->>PG: 会话 advisory lock
        CS->>PG: 查活跃作业
        alt 有 running 作业
            CS--xAPI: RunInFlightError（409）
        else 无
            CS->>PG: 找锚点 user_input（不存在 → 404）
            CS->>PG: deleteForRewind：被删轮次 + 排队中作业的 jobs 行
            CS->>PG: deleteFromSeq(anchor.seq)
            PG-->>CS: 删除行数
        end
    end
    CS-->>API: { deleted }
    API-->>CLI: { id, messageId, restored: true, deletedMessages }
```

要点：同事务、同一把会话 advisory lock（与作业的认领、重试、终态收尾互斥）；库里 `jobs.turnId` 没有外键，所以作业行必须显式删；文件不动，交给 git。回退后 `compact` 行若在被删区间内，视图自动回到全量渲染（context 的契约 1）。

## 6. 非功能性设计

**一致性与并发**：回退事务持会话 advisory lock，与作业认领互斥；先检查 running 再删，杜绝删掉在途轮次。

**安全**：全部按会话寻址的接口经 `findById(id, userId)` 或 `requireConversation`。

**性能**：按目录列会话走复合索引；气泡与轮次列表只读最近 50 轮（两次索引查询），读取量不随会话总长度增长。模型视图在作业启动时仍整段读日志——那是事件日志作为事实源的代价，由压缩控制它占的上下文。

## 7. 测试范围

| 场景 / 规则                                              | 测试                                                                                                                                                                          |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 归属过滤（他人会话 404）                                 | `tests/server/controller/ConversationController.test.ts`、`tests/server/modules/conversation/application/service/conversation.service.test.ts`、`tests/e2e/jobs.flow.test.ts` |
| 回退与作业行清理（同事务删被删轮次与排队作业）           | `tests/server/modules/conversation/application/service/conversation.service.test.ts`                                                                                          |
| 最近 50 轮窗口（走窗口而非整段读；真库验边界与不足全量） | `tests/server/modules/conversation/application/service/conversation.service.test.ts`、`tests/e2e/jobs.repository.test.ts`                                                     |

- **不测与原因**：历史向前翻页——不存在（spec §2 不做）。

## 8. 风险与待确认

- **会话改名由客户端发起**（首条消息后改摘要）——推断，服务端没有自动改名逻辑。
- **归档目录在系统临时根下**：与临时目录同一个根（`/tmp/langvis-workspace`），机器重启后目录消失；归档会话的记录不受影响，工具执行时按需重建目录。
- **窗口之外的轮次界面上看不到**：50 轮之前的记录仍在，但没有入口翻到它，回退也只能选最近 50 轮。
