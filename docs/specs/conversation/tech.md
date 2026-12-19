# 会话 · 技术方案

> 负责人：EverSeen　更新：2026-12-19
> 对应需求：[spec.md](spec.md)
> 分层：接口契约 → [tech.api.md](tech.api.md)；无客户端代码（CLI 在 langvis-cli，网页端无会话列表界面）
>
> 本文 = 概览 + 后端。基线写完整的设计；变更只写改动涉及的部分，且写改动后的完整内容，未变的章节整节删掉。不复述 spec，也不复述其他层文件 — 链接过去。
> 标「可选」的章节按条件删，没标的是基线必填；变更在此之上再删掉所有未涉及的章节。

## 1. 概览

conversation 限界上下文拥有会话、事件日志（历史）、`jobs` 记录，以及 turn 的建立 / 认领 / 重试 / 取消 / 终态事务（后四项的规则归 jobs 的技术方案）。本文只写会话本身：创建与工作目录绑定、归属、快照投影、回退、分组。

```mermaid
flowchart LR
    CLI[CLI / 网页端] --> CC[ConversationController]
    CLI --> GC[ConversationGroupController]
    CC --> CS[ConversationService]
    GC --> REPO[ConversationRepository]
    CS --> REPO
    CS --> WS[WorkspaceService<br/>临时目录]
    CS --> PG[(conversations · conversation_groups · conversation_events · jobs)]
    CS -- projectBubbles / projectTurns --> BUB[气泡快照 / 轮次列表]
    EMAIL[EmailService.archiveToConversation] --> CS
```

**不变量**

- 日志严格按轮次连续（jobs 的 I8）：回退删记录必须同事务删掉被删轮次的作业行与尚未开始的排队作业，持同一把会话 advisory lock。
- 归属统一在 `requireConversation(id, userId)` / 仓储的 `findById(id, userId)` 过滤：不存在与非本人统一 NotFound，不泄漏存在性——行为变更记录在 2026-07-02 的整改里（activate 由 403 改 404）。
- 气泡是只读模型的投影：`projectBubbles` 读完整日志，不受 summary 行影响；在途轮次只出 user 气泡（I7）。
- 回退不动文件；有 running 作业时拒绝（`RunInFlightError`）。
- 会话的工作目录在创建时定下：CLI 传 cwd，网页端 `WorkspaceService.generateEphemeralPath()`。

## 2. 决策与取舍

### 决策 1：会话绑定工作目录，`idx_conversations_user_workspace (userId, workspacePath)`

- **备选**：全局会话列表，用户手动选择工作目录。
- **为什么选它**：工具在一个明确目录里执行，同目录重进接上同一会话（jobs 的 A2）——这是 CLI 的核心体验；按 `(userId, workspacePath)` 建索引让"这个目录的会话"一次查到。
- **何时重新考虑**：网页端成为主入口时。

### 决策 2：历史只读事件日志，气泡是读时投影

- **备选**：单独维护一份消息表（messages + agent_runs，`8cfa7f23` 之前的做法）。
- **为什么选它**：单表 append-only 的事件日志是唯一事实源；气泡、模型视图、用量、压缩全是它的读时投影，没有第二份副本要对账。
- **何时重新考虑**：无。

### 决策 3：回退 = 整段截断 + 删作业行，一个事务，不动文件

- **备选**：软删除标记；只删记录不动作业；文件也回滚。
- **为什么选它**：I8 要求轮次的行相邻，从某条提问起整段截断是唯一不破坏连续性的回退方式；作业行若不删会留下指向不存在轮次的作业（库里 `jobs.turnId` 没有外键——迁移文件声明了但实际未建，见 jobs 的技术方案 §9）；文件回滚交给 git，系统不复制版本控制。
- **何时重新考虑**：无。

### 决策 4：归属不符回 404，不回 403

- **备选**：403 Forbidden 表示"存在但无权"。
- **为什么选它**：403 会泄漏别人的会话是否存在；统一 404 让探测与误判得到同样的响应。2026-07-02 整改把 activate 的归属不符从 403 改为 404，并把散落的归属校验归一到 `requireConversation`。
- **何时重新考虑**：无。

### 决策 5：不做归档 saga / CQRS，邮件归档直接建会话起 turn

- **备选**：`EmailArchivalProcess` 编排器 + `CreateConversationCommand` 经命令总线（`plans/2026-07-02`）。
- **为什么选它**：`947ccb20` CQRS 退场——生成已是持久作业，邮件归档"建会话 → 起 turn"两步由 `EmailService` 直接调 conversation 的应用服务完成，不需要命名 saga 来承载多步业务目标。saga 的判据保留：纯投影/反应留编舞，承载多步业务目标的流程才有命名 saga——本仓目前没有够格的流程。
- **何时重新考虑**：出现跨三个以上 BC、需要补偿的长流程时。

### 决策 6：分组保留数据模型与接口，不再投入界面

- **备选**：删掉分组；重建分组树界面。
- **为什么选它**：网页端已终端化，分组树没有入口；但系统内部仍用分组名做标签（邮件归档会话归入 `Email Archive`），API 与旧客户端兼容。排序用 `order` 整数，初始值 = 同层级最大 + 100；`Ungrouped` 是固定名称的特殊分组，按用户自动创建。
- **何时重新考虑**：spec §2 的条件。

## 3. 代码地图

| 位置                                                                                    | 职责                                                                                                               |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `src/server/modules/conversation/conversation.controller.ts`                            | 会话 HTTP 面：创建 / 按目录列 / 详情 / 更新 / 删除 / 回退 / 消息快照 / 轮次列表                                    |
| `src/server/modules/conversation/conversation-group.controller.ts`                      | 分组 HTTP 面：增删改查 / 排序                                                                                      |
| `src/server/modules/conversation/application/service/conversation.service.ts`           | `create` / `update` / `listByWorkspace` / `getMessages` / `rewind` / `ownsJob`；turn 与作业事务也在这里（见 jobs） |
| `src/server/modules/conversation/infrastructure/persistence/conversation.repository.ts` | TypeORM 仓储：会话、分组、`findById(id, userId)` 归属过滤                                                          |
| `src/server/modules/conversation/contracts.ts`                                          | 端口与错误类型：`ConversationServicePort`、`ConversationNotFoundError`、`RunInFlightError`…                        |
| `src/server/modules/conversation/domain/errors.ts`                                      | 错误 → HTTP 状态映射（404 / 409）                                                                                  |
| `src/server/shared/context/assembler.ts`                                                | `projectBubbles` / `projectTurns` 读模型                                                                           |
| `src/server/infrastructure/workspace/workspace.service.ts`                              | `generateEphemeralPath()`：网页端临时目录                                                                          |
| `src/shared/entities/Conversation.ts`、`ConversationGroup.ts`、`ConversationEvent.ts`   | 实体；`idx_conversations_user_workspace`                                                                           |
| `src/shared/dto/controller/conversation.dto.ts`、`conversation-group.dto.ts`            | DTO 与 schema                                                                                                      |

**约定**：会话 id `conv_`、事件 id `evt_`、分组 id `convgrp_`（`generateId`）；时间戳在应用层；输入形状校验在 DTO 边界，归属校验在服务方法 / 仓储。

## 4. 数据模型

**conversations**

| 字段                  | 类型               | 说明                                                     |
| --------------------- | ------------------ | -------------------------------------------------------- |
| id                    | varchar(16) PK     | `conv_` 前缀                                             |
| name                  | varchar(255)       | 占位 `New chat`，首条消息后改摘要（客户端发起更新）      |
| config                | json null          | 会话配置：模型、能力预设、授权模式、上下文选项、守卫阈值 |
| groupId               | varchar(16)        | 所属分组                                                 |
| order                 | int，默认 0        | 组内排序                                                 |
| userId                | uuid               | 归属                                                     |
| workspacePath         | varchar(1024) null | 工作目录                                                 |
| createdAt / updatedAt | timestamp          |                                                          |

索引：`idx_conversations_user_workspace (userId, workspacePath)`。

删除会话由外键级联到事件日志与作业行（`conversation_events`、`jobs` 对 `conversations` 都是 `ON DELETE CASCADE`）；运行中的作业随行消失后，运行器下一次心跳更新 0 行即停手。

**conversation_groups**：`id`、`name`、`order`、`userId`、`createdAt`；`UNGROUPED_GROUP_NAME = 'Ungrouped'`。

**conversation_events**（历史，append-only）：`id`（`evt_`）、`conversationId`、`seq`、`type`、`payload`、`at`。行的类型见 context 与 jobs 的技术方案。

**关键查询**

- 按目录列会话：`WHERE userId = $1 AND workspacePath = $2`，走 `idx_conversations_user_workspace`。
- 归属读取：`findById(id, userId)` → `WHERE id = $1 AND userId = $2`，0 行即 404。
- 回退：一个事务——会话 advisory lock → 拒绝 running → 找锚点 `user_input` → `deleteForRewind` 删被删轮次的作业 → `deleteFromSeq(anchor.seq)`。

## 5. 核心流程

进入会话的链路里，登录、历史回放、挂流的时序在 jobs 的技术方案场景 A（A1、A3、A4）；会话本身的三个流程在这里。

### 5.1 新建会话——CLI

CLI 启动时按当前目录找会话；有则复用最新的一个，没有才建。

```mermaid
sequenceDiagram
    autonumber
    participant CLI as CLI<br/>initializeLangvis
    participant Client as LangvisClient
    participant API as ConversationController
    participant CS as ConversationService
    participant PG as Postgres<br/>conversations · conversation_groups · conversation_events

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
        API->>CS: create({ name, config, workspacePath, groupId?, groupName? })
        alt 指定 groupName
            CS->>PG: 按名查找或创建分组
        else 未指定
            CS->>PG: 查该用户的 Ungrouped，没有则建
        end
        CS->>PG: INSERT conversation（order = 同层级最大 + 100）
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
    API->>CS: create({ name, config })
    CS->>WS: generateEphemeralPath()
    WS-->>CS: 临时目录
    CS->>PG: Ungrouped 分组 + INSERT conversation
    CS-->>API: 新会话
    API-->>Web: 201
    Note over ES: 邮件页点"归档"：不走 HTTP，直接调应用服务
    ES->>CS: create({ name: 归档邮件: 主题, config: 默认模型, groupName: Email Archive })
    CS->>PG: 按名查找或创建 Email Archive 分组 + INSERT conversation
    CS-->>ES: 新会话
    ES->>CS: startTurn（见 jobs）
```

要点：网页端会话没有目录，系统生成临时目录——工具只能在一个一次性目录里执行；邮件归档会话归入 "Email Archive" 分组，这是分组界面废弃后分组仍在用的地方。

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

**安全**：全部按会话寻址的接口经 `findById(id, userId)` 或 `requireConversation`；分组接口同样按 `userId` 过滤。

**性能**：按目录列会话走复合索引；气泡与轮次列表全量读日志再投影——个人规模可接受，超长会话由压缩控制日志读量（`compact` 之前的行仍要读，但只投影问答）。

## 7. 测试范围

- **必须覆盖**（已有）：归属过滤（他人会话 404）——`tests/server/controller/ConversationController.test.ts`、`conversation.service.test.ts`、`tests/e2e/jobs.flow.test.ts`；回退与作业行清理——`conversation.service.test.ts`；分组 CRUD 与排序——`ConversationController` / 仓储测试。
- **不测与原因**：分组界面——不存在。

## 8. 风险与待确认

- **分组接口仍在、界面已无**：旧客户端可用，但没有契约说明哪些分组名是系统保留的（`Ungrouped`、`Email Archive`）。
- **会话改名由客户端发起**（首条消息后改摘要）——推断，服务端没有自动改名逻辑。
- **气泡投影全量读日志**：超长会话每次快照都读完整日志；压缩不改日志，只改视图。
