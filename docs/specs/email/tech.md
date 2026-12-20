# 邮件收件箱 · 技术方案

> 负责人：EverSeen　更新：2026-12-20
> 对应需求：[spec.md](spec.md)
> 分层：接口契约 → [tech.api.md](tech.api.md)；前端方案 → [tech.frontend.md](tech.frontend.md)
>
> 本文是「邮件收件箱」的基线技术方案（概览 + 后端），细节增量于 [spec.md](spec.md)。

## 1. 概览

邮件收件箱由三段组成，前两段不在本仓：服务器上的 Postfix 收下投到收件地址的信，经 `/etc/aliases` 管道给收信脚本 `/opt/mail-handler/inbound.sh`；脚本把原始 MIME 包成 JSON、带共享密钥 POST 给 langvis 的 `/api/emails/inbound`；langvis 解析、清洗正文、落 `archived_emails` 表。网页端的邮件页读这张表；"归档"把邮件交给 agent——建一个归档会话并起一轮生成，流程归 [文档归档与检索](../document-agent/tech.md) 与 [对话生成](../jobs/tech.md)。

```mermaid
flowchart LR
    MX[邮件服务 Postfix<br/>服务器] --> SH[收信脚本 inbound.sh<br/>服务器]
    SH -- "POST /api/emails/inbound<br/>X-Inbound-Secret" --> EC[EmailController]
    EC --> ES[EmailService]
    ES -- mailparser --> PG[(archived_emails)]
    WEB[邮件页 Emails] -- "GET /api/emails…" --> EC
    ES -- "create（归档目录）+ startTurn" --> CS[ConversationService]
    CS --> PG
    CS --> JOBS[作业脊柱]
```

**不变量**

- 推送接口不走登录，只认 `X-Inbound-Secret`：缺失或不符一律 401，比对用 sha256 摘要后的常量时间比较。
- 原始 MIME 不落库：落库的只有清洗后的正文、发件人/收件人/主题/时间、附件数量与文件名、邮件头（`metadata.raw.headers`）。
- 同一 Message-ID 只存一份：唯一索引 `idx_archived_emails_message_id` 是闸，先查后插只是快路径（§4 Q1）。
- "已归档"只增不回滚；点归档一定建一个新的归档会话，且一定落在归档目录。
- 归档接口的响应不等 agent：会话建好、turn 入队即返回。

## 2. 决策与取舍

### 决策 1：收信用服务器推送，不做 IMAP 拉取

- **备选**：langvis 定时用 IMAP IDLE 轮询一个邮箱；用第三方邮件 webhook 服务。
- **为什么选它**：产品取舍同 spec §2。代价是 langvis 不在线时那封信会丢（决策 2）。
- **何时重新考虑**：收件地址搬到跑不了脚本的服务商。

### 决策 2：推送失败即丢信，不重投、不退信

- **备选**：脚本在 HTTP 非 200 时退出非 0，让 Postfix 按默认策略重投并最终退信；脚本把失败的原始邮件写到服务器目录，事后人工补投。
- **为什么选它**：拍板接受（spec §2）——重投会让同一封信在 langvis 恢复后集中到达，退信会退到转发者的 QQ 邮箱，两者都比丢信更扰人。
- **何时重新考虑**：spec §2 的条件——丢信实际影响了使用；到时改的是服务器上的脚本，不是本仓。

### 决策 3：共享密钥 + 仅本机回环

- **备选**：脚本带用户登录态；mTLS；不设防（只监听回环）。
- **为什么选它**：产品理由同 spec §2。实现上：接口 `@Public()` 但必须带 `X-Inbound-Secret`（`VITE_INBOUND_SECRET`），脚本写死推到 `http://localhost:55880`——一把密钥足以挡住到达该端口的任何其他来源。
- **何时重新考虑**：推送方不在同一台机器上。

### 决策 4：正文存清洗后的 HTML，原始 MIME 不落库

- **备选**：存原始 MIME 全文，读时再解析；只存纯文本。
- **为什么选它**：产品理由同 spec §2（纯文本会丢掉 newsletter 的排版）。清洗用 `sanitizeHtml`，邮件头保留在 `metadata.raw.headers`（归档与排障用得上）。
- **何时重新考虑**：需要原样回放或留档。

### 决策 5：Message-ID 幂等靠唯一索引，先查后插只是快路径

- **备选**：只靠先查后插；去掉先查，直接插并捕获 23505。
- **为什么选它**：先查后插在并发重放时有双写窗口，唯一索引（迁移 `1788134400012`）是最后一道闸；保留先查是为了让重复推送的常见路径不写日志、不抛错。撞索引按"已存在"处理——回 success、无 id。
- **何时重新考虑**：无。

### 决策 6：归档 = 标记 + 建归档会话 + 起 turn，响应不等 agent

- **备选**：服务端静默入库（不建会话）；同步等 agent 完成再回响应。
- **为什么选它**：产品取舍同 spec §2（与 [document-agent/tech.md](../document-agent/tech.md) 决策 5 一致）。状态先行是因为"已归档"的语义是"已交给 agent"，agent 失败不回滚（spec §4.3）；`startTurn` 是 fire-and-forget，HTTP 在会话建好后即返回。
- **何时重新考虑**：无。

### 决策 7：不识别转发

- **备选**：解析 `Resent-From` / `X-Forwarded-For` 头记原始发件人；解析主题的 `Fw:` 前缀。
- **为什么选它**：拍板不做（spec §2）——80% 的来信是 QQ 邮箱转发，QQ 不带这两个头；`Fw:` 前缀解析不可靠且没有检索需求。
- **何时重新考虑**：需要按原始发件人检索转发来的信。

### 决策 8：解析走 mailparser 懒加载，30 秒超时

- **备选**：启动时加载 mailparser；不设超时。
- **为什么选它**：`mailparser` 很重，只有收信用得上，`processInbound` 里动态 import；`Promise.race` 30 秒兜底，防止畸形邮件把请求挂死——超时按解析失败处理（500，脚本侧丢信）。
- **何时重新考虑**：无。

## 3. 代码地图

| 位置                                                                      | 职责                                                                                             |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `src/server/modules/email/email.controller.ts`                            | HTTP 面：列表 / 详情 / 删除 / 归档；`POST /api/emails/inbound`（`@Public()` + 密钥）             |
| `src/server/modules/email/application/service/email.service.ts`           | `processInbound`（解析、清洗、入库）、`archive`、`archiveToConversation`、`composeArchivePrompt` |
| `src/server/modules/email/infrastructure/persistence/email.repository.ts` | TypeORM 仓储：`archived_emails` 的列表筛选、按 id / messageId 取、保存、删除、改状态             |
| `src/server/modules/email/domain/port/email.repository.port.ts`           | `EmailRepositoryPort` 与数据形状（`EmailListParams`、`CreateEmailData`…）                        |
| `src/server/modules/email/contracts.ts`                                   | `ArchiveEmailResult`（归档接口的返回形状）                                                       |
| `src/server/modules/email/domain/errors.ts`                               | `EmailNotFoundError` → 404（`raw` 缺失不走领域错误：`simpleParser('')` 抛错 → 500）              |
| `src/server/modules/email/email.module.ts`、`email.di-tokens.ts`          | 装配：控制器、服务、仓储（`EMAIL_REPOSITORY` 符号）；依赖 ConversationModule                     |
| `src/shared/entities/Email.ts`                                            | `archived_emails` 实体与三个索引                                                                 |
| `src/shared/dto/controller/email.dto.ts`                                  | 入站推送、列表查询的 DTO 与 schema；响应类型                                                     |
| `src/client/store/modules/email.ts`                                       | 网页端 store：列表 / 详情 / 删除 / 归档四个接口声明                                              |
| `src/client/pages/Emails/index.tsx`                                       | 邮件页（见 tech.frontend.md）                                                                    |

**收信侧（服务器上，不在本仓，手工维护）**——实际值（收件域名、本地用户、密钥）不写进本仓：仓的 GitHub 镜像是公开的，而收信侧没有垃圾过滤，地址公开就等于给垃圾邮件开了一个带入库的口子；要看实际配置，在服务器上跑 `postconf -n`、看 `/etc/aliases`。

| 位置（服务器）                       | 是什么                                                                                                                                                                                                                                                                                                  |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Postfix（`postfix@-.service`）       | 收信：`myhostname = <收件域名>`，`mydestination = $myhostname, localhost`，`inet_interfaces = all`，`recipient_delimiter = +`，`smtpd_relay_restrictions = reject_unauth_destination, check_policy_service unix:private/policy-spf`（SPF 检查），TLS 可选（自签证书）。没有本地邮箱：全部投递走别名管道 |
| `/etc/aliases`                       | `everseen: "\|/opt/mail-handler/inbound.sh"`——投给 `everseen@…`（含 `everseen+任意后缀@…`）的信都管道给脚本                                                                                                                                                                                             |
| `/opt/mail-handler/inbound.sh`       | 读 stdin 的原始 MIME → `jq -Rs '{"raw": .}'` → `curl POST http://localhost:55880/api/emails/inbound`，头 `X-Inbound-Secret`；结果追加到日志。属主 `nobody:nogroup`                                                                                                                                      |
| `/opt/mail-handler/config`           | `INBOUND_SECRET=<密钥>`，须与 langvis `.env` 的 `VITE_INBOUND_SECRET` 一致                                                                                                                                                                                                                              |
| `/opt/mail-handler/mail-handler.log` | 每封两行：`Started` 与 `Result: <响应体> HTTP_CODE:<码>`；无轮转                                                                                                                                                                                                                                        |

**约定**：邮件 id `mail_` 前缀（`generateId`）；时间戳在应用层给值（`sentAt` 取邮件头的 Date，缺失用当前时间；`receivedAt`/`createdAt` 为入库时刻）；输入形状校验在 DTO 边界，密钥校验在控制器；端口 55880 写死在脚本里，改 langvis 端口要同步改脚本。

## 4. 数据模型

**archived_emails**

| 字段            | 类型              | 说明                                                   |
| --------------- | ----------------- | ------------------------------------------------------ |
| id              | varchar(50) PK    | `mail_` 前缀                                           |
| messageId       | varchar(500)      | 邮件的 Message-ID；幂等键，唯一索引                    |
| from            | varchar(255)      | 发件人地址（第一个）                                   |
| fromName        | varchar(255) null | 发件人显示名                                           |
| to              | varchar(255)      | 收件人地址（第一个）                                   |
| subject         | varchar(1000)     | 主题，缺失为空串                                       |
| content         | text              | 清洗后的 HTML 正文；无 HTML 时为纯文本                 |
| sentAt          | timestamp         | 邮件头的发送时间；缺失用入库时刻                       |
| receivedAt      | timestamp         | 入库时刻                                               |
| createdAt       | timestamp         | 入库时刻（与 receivedAt 同值）                         |
| attachmentCount | int               | 附件数量                                               |
| attachmentNames | simple-array null | 附件文件名列表；无附件为 null                          |
| metadata        | jsonb null        | `{ raw: { headers } }`——邮件头对象；原始 MIME 不在其中 |
| status          | varchar(20)       | `unarchived`（默认）/ `archived`                       |
| archivedAt      | timestamp null    | 点归档的时刻；再次归档会更新                           |

索引：PK `id`；`idx_archived_emails_message_id (messageId)` **唯一**（迁移 `1788134400012`，取代 0001 的非唯一索引）；`IDX_c38b58093587c1c8880ac85ba7 (from)`、`IDX_d62a8c744cd1d0f4ed9315f94f (sentAt)`（迁移 `1788134400001`）。没有保留策略；删除邮件不影响文档库里已归档的文档。

**关键查询**

**Q1：按 Message-ID 查是否已存在**（§5 场景 A）— 命中 `idx_archived_emails_message_id`，预期 ≤1 行、<1ms

```sql
SELECT 1 FROM archived_emails WHERE "messageId" = $1 LIMIT 1
```

**Q2：收件箱列表**（§5 场景 C）— `sentAt` 范围命中 `IDX_d62a8c744cd1d0f4ed9315f94f`；`from` / `subject` 是 `%子串%` 匹配，用不上索引，全表扫 ~2k 行，预期 <50ms；`ORDER BY "sentAt" DESC` 走索引倒序。只选列表用的列，不读 `content`（每行约 18 KB）与 `metadata`——正文只在详情接口按主键取

```sql
SELECT id, "messageId", "from", "fromName", "to", subject, "sentAt", "receivedAt", "createdAt",
       "attachmentCount", "attachmentNames", status, "archivedAt"
FROM archived_emails
WHERE ("from" ILIKE '%q%' OR …) AND "sentAt" BETWEEN $1 AND $2 AND status = $3
ORDER BY "sentAt" DESC LIMIT 10 OFFSET 0
```

（实现是 TypeORM `findAndCount` 的 `select` 属性映射：同一条件再跑一次 `COUNT(*)`。未选的列在实体上仍是 `undefined` 的类字段——键存在、值为空，JSON 序列化时不出现。）

## 5. 核心流程

**状态机**

```mermaid
stateDiagram-v2
    state "unarchived" as Unarchived
    state "archived" as Archived
    [*] --> Unarchived: 收信脚本推送 / 解析成功 / 唯一索引兜底（§4 Q1）
    Unarchived --> Archived: 用户点归档（EmailService.archiveToConversation）/ 邮件存在 / 无并发控制
    Archived --> Archived: 用户再次归档（确认后）/ archivedAt 更新
    Unarchived --> [*]: 用户删除
    Archived --> [*]: 用户删除
```

### 场景 A：收信入库（spec §4.1）

触发：Postfix 把一封信管道给脚本，脚本推送到 langvis。

```mermaid
sequenceDiagram
    autonumber
    participant MX as 邮件服务 Postfix
    participant SH as 收信脚本 inbound.sh
    participant API as EmailController
    participant Svc as EmailService
    participant Repo as EmailRepository
    participant DB as PostgreSQL

    MX-)SH: 原始 MIME 写入 stdin（经 /etc/aliases 管道）
    SH->>API: POST /api/emails/inbound，头 X-Inbound-Secret
    alt 密钥缺失或不符
        API-->>SH: 401 Unauthorized
        SH->>SH: 记日志，退出 0（Postfix 视为已投递）
    else 密钥正确
        API->>Svc: processInbound(raw)
        Svc->>Svc: mailparser 解析，30 秒超时
        Svc->>Repo: existsByMessageId(messageId)
        Repo->>DB: SELECT 1 … WHERE messageId
        DB-->>Repo: 是否存在
        alt 已存在
            Svc-->>API: success（无 id）
        else 新邮件
            Svc->>Svc: sanitizeHtml(正文)，附件名取解析结果
            Svc->>Repo: save(email)
            Repo->>DB: INSERT archived_emails
            DB-->>Repo: 行
            Repo-->>Svc: email
            Svc-->>API: success + id
        end
        API-->>SH: 200 { success, id }
    end
    SH->>SH: 记日志（Result + HTTP_CODE）
```

**要点**：脚本的 `curl` 不带重试、不判状态码，退出码恒为 0——Postfix 不会重投，失败即丢（决策 2）；`processInbound` 解析失败抛错 → 异常过滤器 500 → 控制器日志 `Archive failed`；`raw` 缺失时 `simpleParser('')` 抛错，同样走 500。先查后插之间同一封信被重放：`INSERT` 撞唯一索引，`archive` 把 23505 当作"已存在"回 success。

**异常**：解析超时（30 秒）→ 500 → 丢信；`INSERT` 失败（库不可达）→ `archive` 捕获后返回 `{ success: false, error }` → 500 → 丢信；邮件无 Date 头 → `sentAt` 用入库时刻；无 HTML 也无纯文本 → `content` 为空串，照常入库。

### 场景 B：归档到文档库（spec §4.3）

触发：邮件页点"归档"。

```mermaid
sequenceDiagram
    autonumber
    participant Web as 邮件页 Emails
    participant API as EmailController
    participant Svc as EmailService
    participant Repo as EmailRepository
    participant Conv as ConversationService
    participant WS as WorkspaceService
    participant DB as PostgreSQL

    Web->>API: POST /api/emails/archive/:id（cookie）
    API->>API: AuthPort.getUserId(cookie)
    API->>Svc: archiveToConversation(id, userId)
    Svc->>Repo: getById(id)
    Repo->>DB: SELECT … WHERE id
    DB-->>Repo: 邮件（不存在 → EmailNotFoundError → 404）
    Svc->>Repo: updateStatus(id, archived)
    Repo->>DB: UPDATE status = archived, archivedAt = now()
    Svc->>WS: archiveDirectory()
    WS-->>Svc: <工作区根>/email-archive（不存在则建）
    Svc->>Conv: create({ name: 归档邮件: 主题, config: 默认模型, workspacePath, source: 'email' })
    Conv->>DB: INSERT conversations
    Conv-->>Svc: 会话
    Svc--)Conv: startTurn（异步 archiveFlow，不等）
    Svc-->>API: { emailId, conversationId }
    API-->>Web: 200 { conversationId }
    Web->>Web: 新标签打开 /?conversationId=…
    Conv-)Jobs: 作业入队（见 jobs 的技术方案）
```

**要点**：没有事务包住"改状态 + 建会话"——状态先落库，建会话失败时状态已是 archived（spec §4.3 的语义：不回滚）；`startTurn` 由 `archiveFlow` 在 `void` 里跑，提示词由 `composeArchivePrompt` 拼（正文经 `htmlToMarkdown`），失败只记日志；用户身份来自 cookie，会话归属该用户。

**异常**：默认聊天模型不存在 → `modelId: undefined`，会话照建，首轮由默认配置兜底；`startTurn` 失败（如会话配置解析失败）→ 日志 error，会话留在归档目录，状态不变。

### 场景 C：浏览与查看（spec §4.2）

列表 `GET /api/emails` → `EmailService.list` → `EmailRepository.list`（`findAndCount`，§4 Q2）；详情 `GET /api/emails/:id` → 主键直查；删除 `DELETE /api/emails/:id` → 主键删，0 行 → 404。没有业务分支，无时序图。

## 6. 异步与定时任务

| 任务                  | 触发                       | 幂等键               | 重试 | 失败处理                                         |
| --------------------- | -------------------------- | -------------------- | ---- | ------------------------------------------------ |
| `archiveFlow` 起 turn | 归档接口返回前 `void` 启动 | 作业的幂等键（jobs） | 无   | 日志 error；状态不回滚；用户在归档会话里看到结果 |

没有定时任务；收信完全由服务器侧驱动。

## 7. 非功能性设计

**性能与容量**：解析 30 秒超时、HTML 10 MB 上限（mailparser 选项）；列表接口不读正文与邮件头（§4 Q2），一页 10 条只有列表字段；正文（每行约 18 KB，全表 36 MB）只在打开详情时按主键取一次。

**一致性与并发**

- **事务边界**：收信入库是单表 `INSERT`，无事务；归档的"改状态"与"建会话"是两次独立写，不包事务（§5 场景 B）。
- **跨服务链路**：收信脚本 → HTTP → langvis，直发、无补偿：失败即丢信（决策 2）。归档 → 作业脊柱是异步的，一致性由 jobs 保证。
- **并发控制**：`messageId` 由唯一索引兜底——并发重放时后到者撞 23505，按已存在处理；归档的 `UPDATE` 无守卫，再次归档允许。
- **读写**：单库，无读写分离。

**可用性与降级**：langvis 不在线时来信丢失；`archived_emails` 不可达时列表 / 详情 / 归档报 500，收信侧不受影响（脚本只会得到 000 / 500）。

**安全**：`X-Inbound-Secret` 用 sha256 摘要后的 `timingSafeEqual` 比对，不泄漏内容与长度；`inbound` 是 `@Public()` 路由，安全完全依赖密钥——密钥为空时一律 401；正文经 `sanitizeHtml` 入库，页面用 `dangerouslySetInnerHTML` 渲染清洗后的内容；列表 / 详情 / 删除 / 归档都要求登录（全局 AuthGuard），不按用户隔离（spec §2）。

**兼容**：收信侧配置不随本仓部署；换密钥要同时改 `/opt/mail-handler/config` 与 langvis `.env` 并重启 langvis（脚本每次运行重新 source 配置，不用重启）。

## 8. 可观测性与运维

- **日志**：langvis 侧 `EmailController`：`Invalid or missing inbound secret`（warn）、`Archive failed: …`（error）、`Email archived successfully: id=…`（info）；`EmailService`：`Email parsed: messageId=… from=… subject=…`、`Email saved successfully`。服务器侧 `/opt/mail-handler/mail-handler.log` 每封两行，`HTTP_CODE:000` 即 langvis 不在线。
- **指标与告警**：无专属指标；生产日志只写文件 `logs/langvis-<日期-小时>.log`（info 级），`pm2 logs` 里只有 error。
- **开关与配置**：`VITE_INBOUND_SECRET`（langvis `.env`）；服务器侧 `/opt/mail-handler/config` 的 `INBOUND_SECRET` 与脚本里的端口 `55880`。

## 9. 测试范围

- **必须覆盖**（已有）：

| 场景 / 规则                                                                                             | 测试                                                                   |
| ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| 列表参数透传（筛选、分页）                                                                              | `tests/server/modules/email/application/service/email.service.test.ts` |
| `archive` 的 Message-ID 幂等：已存在 → success 无 id；撞唯一索引 23505 同样 success；其他落库错误回失败 | `tests/server/modules/email/application/service/email.service.test.ts` |
| 附件数量与文件名落库、无附件为 null                                                                     | `tests/server/modules/email/application/service/email.service.test.ts` |
| `archiveToConversation` 落归档目录、以登录用户建会话、起 turn 进该会话                                  | `tests/server/modules/email/application/service/email.service.test.ts` |
| 删除与改状态按仓储返回                                                                                  | `tests/server/modules/email/application/service/email.service.test.ts` |
| 真库：同一 Message-ID 第二次插入被唯一索引拒绝；列表序列化后不含正文与邮件头，详情是整行                | `tests/e2e/email.repository.test.ts`                                   |

- **不测与原因**：收信脚本（服务器上的 bash + curl，不在本仓）；mailparser 与 sanitizeHtml（第三方）；`inbound` 的 401 分支（控制器一行常量时间比较，e2e 基线未覆盖，见 §10）。

## 10. 风险与待确认

- **列表的子串搜索全表扫**：`from` / `subject` 是 `%子串%` 匹配，用不上索引；千封量级无感，万封时建 trigram 索引。
- **收信脚本把端口写死**：`localhost:55880`；langvis 换端口后收信静默失败（只有服务器侧日志可见）。
- **服务器侧无人管**：`/opt/mail-handler` 属主 nobody、日志无轮转；Postfix 用自签证书、只有 SPF 检查，没有 DKIM / DMARC / 垃圾过滤——这些都在本仓之外。
- **`inbound` 接口无 e2e**：401 与成功路径只有单测间接覆盖（`processInbound` 未直测）。

| 问题                                | 影响                 | 负责人   | 状态         |
| ----------------------------------- | -------------------- | -------- | ------------ |
| 收信脚本失败策略：丢信              | langvis 不在线时丢信 | EverSeen | 已确认：接受 |
| 转发识别：不做                      | 不记原始发件人       | EverSeen | 已确认：不做 |
| 附件文件名：解析结果直接落库        | —                    | EverSeen | 已确认       |
| Message-ID 唯一索引、列表与详情拆开 | —                    | EverSeen | 已确认       |
