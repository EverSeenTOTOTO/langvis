# 文档归档与检索 · 技术方案

> 负责人：EverSeen　更新：2026-12-19
> 对应需求：[spec.md](spec.md)
> 分层：接口契约 → [tech.api.md](tech.api.md) · 前端方案 → [tech.frontend.md](tech.frontend.md)
>
> 本文 = 概览 + 后端。基线写完整的设计；变更只写改动涉及的部分，且写改动后的完整内容，未变的章节整节删掉。不复述 spec，也不复述其他层文件 — 链接过去。
> 标「可选」的章节按条件删，没标的是基线必填；变更在此之上再删掉所有未涉及的章节。

## 1. 概览

两块：agent 侧的归档与检索（一个技能、五个工具），和一个独立的 document 限界上下文（HTTP CRUD、持久化、向量检索）。工具通过 `DOCUMENT_REPOSITORY` 端口跨 BC 调用持久化；向量由自托管的 bge-m3 生成，存在 pgvector 里，HNSW 余弦索引在启动时幂等补建。邮件页的"归档"按钮是第三个入口——它不直接入库，而是建一个会话让 agent 跑技能。

```mermaid
flowchart LR
    U[用户 / 终端] --> SK[document_archive 技能]
    EP[邮件页 归档按钮] --> ES[EmailService.archiveToConversation]
    ES --> SK
    SK --> ME[DocumentMetadataExtract]
    SK --> DS[DocumentStore]
    SK --> Q[DocumentSearch]
    ME -. chatContent .-> LLM[自托管对话模型]
    DS --> EG[EmbeddingGenerate]
    Q --> EG
    EG -. embed .-> EMB[自托管 bge-m3]
    DS --> PORT[DocumentRepositoryPort]
    Q --> PORT
    PORT --> REPO[DocumentRepository]
    WEB[文档页] --> CTRL[DocumentController]
    CTRL --> PORT
    REPO --> PG[(PostgreSQL + pgvector)]
```

**不变量**

- 文档与分块同生共死：`saveDocumentWithChunks` 在一个事务里写两张表；`document_chunks.document_id` 外键 `ON DELETE CASCADE`。任何路径都不允许只写一半。
- `rawContent` 永远是完整原文：既无 `rawContent` 也无 `rawFile` 的输入直接抛错，不存空文档。
- 向量维度等于当前向量模型的维度（bge-m3 → 1024，`embedding vector(1024)`）。换模型必须全库重算——混维会让 HNSW 索引与 `<=>` 查询失效。
- 分块与向量只在 `DocumentStore` 内部生成；调用方只传 `document`，不传 chunks 或 embeddings，`number[][]` 不进模型上下文。
- 读写不按用户过滤（设计如此，spec §2）。若将来加用户维度，列表、详情、删除、向量检索四处必须一起改。

## 2. 决策与取舍

### 决策 1：向量模型用自托管 bge-m3（1024 维），不用托管 API

- **备选**：302AI / OpenAI text-embedding-ada-002（1536 维）——最初的做法。
- **为什么选它**：`eb7d1270` 把对话、向量、语音一并迁到自托管服务，去掉外部付费接口与网络依赖（spec §6）；bge-m3 多语言，对中文语料友好。
- **何时重新考虑**：自托管质量跟不上，或需要更长上下文的向量模型。

### 决策 2：分块默认按段落（1000 / 200 字符），固定切分作备选，语义分块不做

- **备选**：固定长度切分；按语义边界切分（旧文档列为后续扩展，未实现）。
- **为什么选它**（推断，待负责人确认）：段落边界保住语义完整性，命中的是一段可读的话；固定切分会把句子拦腰截断，只适合结构化文本。尾块不足 200 字符并入前块，避免无意义的碎向量。
- **何时重新考虑**：spec §2 的条件——命中明显偏碎或上下文不完整。

### 决策 3：分块与向量在 `DocumentStore` 内部完成，调用方只传 `document`

- **备选**：模型分别调用 content_chunk、embedding_generate、document_store，自己搬运 chunks 和 embeddings（旧设计）。
- **为什么选它**：代码注释记的理由——`number[][]` 不进模型循环，省上下文也少一类参数错误；分块参数是存储层的内部细节，不暴露给模型。工具间复用走 `ToolService.resolve`。
- **何时重新考虑**：需要让模型按文档类型选不同分块策略时。

### 决策 4：大原文走落盘文件，工具自读，不回流上下文

- **备选**：模型把全文放进工具参数 `rawContent`。
- **为什么选它**：`web_fetch` 与邮件的大输出在写入时已被卸载为工作目录里的文件，工具按 `rawFile` 名从 `workDir` 读全文，原文不经过模型上下文。`rawFile` 优先于 `rawContent`；两者都缺明确报错。
- **何时重新考虑**：卸载机制改变时。

### 决策 5：元数据由对话模型提取，JSON 模式，只看前 8000 字符

- **备选**：对全部分块 map-reduce 提取再合并；人工填写。
- **为什么选它**：一次调用、成本可控；8000 字符足以判断多数文档的标题与分类。`summary` 截到 50 字、`category` 缺失归 `other`、关键词容错（字符串或数组皆可）。
- **何时重新考虑**：spec §9 待办——长文摘要与分类不准时改为分段提取。

### 决策 6：HNSW 余弦索引由启动钩子幂等补建，不走 ORM 迁移

- **备选**：TypeORM 实体装饰器建索引（表达不了 `USING hnsw … vector_cosine_ops`）；手写迁移。
- **为什么选它**：`VectorIndexInitializer` 在启动时执行 `CREATE INDEX IF NOT EXISTS`，实体上只挂同名 `@Index(…, { synchronize: false })` 防 synchronize 误删。重跑安全。
- **何时重新考虑**：项目引入正式迁移体系时。

### 决策 7：相似度阈值在代码层后过滤，不进 SQL

- **备选**：`WHERE 1 - (embedding <=> $1) >= $threshold`。
- **为什么选它**（推断，待负责人确认）：HNSW 不保证带过滤条件的召回，先取 LIMIT 再过滤更简单、结果可预期（可能少于 limit 条）。
- **何时重新考虑**：阈值成为常用参数，或需要"恰好 N 条"时。

## 3. 代码地图

| 位置                                                                           | 职责                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/server/modules/document/`                                                 | document 限界上下文：`document.controller.ts`（HTTP）、`application/document.service.ts`、`domain/port/document.repository.port.ts`（端口）、`infrastructure/persistence/document.repository.ts`（TypeORM + 原生 SQL 向量检索）、`document.di-tokens.ts`（`DOCUMENT_REPOSITORY`） |
| `src/shared/entities/Document.ts`、`DocumentChunk.ts`                          | 两张表的实体；`DocumentCategory`、`DocumentSourceType`、`DocumentMetadata`；HNSW 索引名常量                                                                                                                                                                                       |
| `src/shared/dto/controller/document.dto.ts`                                    | 列表 / 详情 / 删除的 DTO 与 JSON schema（`pageSize` 1–100）                                                                                                                                                                                                                       |
| `src/server/infrastructure/database/vector-index-initializer.ts`               | 启动时幂等补建 HNSW 索引                                                                                                                                                                                                                                                          |
| `src/server/infrastructure/llm/llm.provider.ts`                                | `embed()`：每批 32 条调用向量服务，对调用方透明                                                                                                                                                                                                                                   |
| `src/server/modules/agent/implementations/tools/DocumentMetadataExtract/`      | LLM 提取元数据；提示词含分类→字段表                                                                                                                                                                                                                                               |
| `…/tools/DocumentStore/`                                                       | 读原文 → 分块 → 向量 → 事务入库                                                                                                                                                                                                                                                   |
| `…/tools/ContentChunk/`                                                        | 段落 / 固定两种切分策略                                                                                                                                                                                                                                                           |
| `…/tools/EmbeddingGenerate/`                                                   | 调 `ctx.llm.embed`，默认模型为 provider 的主向量模型                                                                                                                                                                                                                              |
| `…/tools/DocumentSearch/`                                                      | 问题向量化 → 余弦检索 → 阈值过滤                                                                                                                                                                                                                                                  |
| `…/skills/document_archive/skill.md`                                           | agent 技能：入口判断、邮件三选一、链接筛选、批量并发                                                                                                                                                                                                                              |
| `src/server/modules/email/application/service/email.service.ts`                | `archiveToConversation`：邮件页归档入口                                                                                                                                                                                                                                           |
| `src/client/pages/Documents/index.tsx`、`src/client/store/modules/document.ts` | 文档页与接口声明                                                                                                                                                                                                                                                                  |

**约定**：跨 BC 只经 `DOCUMENT_REPOSITORY` 端口（SCREAMING token = 跨边界，`.dependency-cruiser` 在 `make lint` 强制）；工具间复用走 `ToolService.resolve(ToolIds.X)`，不直接 new；时间戳在应用层 `new Date()`；ID 用 `generateId(prefix)`。

## 4. 数据模型

**documents**

| 字段                  | 类型                  | 说明                                                                        |
| --------------------- | --------------------- | --------------------------------------------------------------------------- |
| id                    | uuid PK               | `generateId` 之外唯一的例外：TypeORM 生成                                   |
| title                 | varchar(500) not null | LLM 提取，缺省 `Untitled`                                                   |
| summary               | text null             | 一句话摘要，截到 50 字                                                      |
| keywords              | simple-array not null | 逗号拼接存储；LIKE 匹配的对象之一                                           |
| category              | varchar(50) not null  | `tech_blog` / `social_media` / `paper` / `documentation` / `news` / `other` |
| sourceUrl             | varchar(2000) null    | 来源链接                                                                    |
| sourceType            | varchar(20) null      | 类型只含 `web` / `file` / `text`；技能会写 `email`，见 §12                  |
| rawContent            | text not null         | 完整原文                                                                    |
| metadata              | jsonb null            | 按分类的专属字段（`DocumentMetadata`）                                      |
| createdAt / updatedAt | timestamp             | 应用层时间                                                                  |

**document_chunks**

| 字段       | 类型                    | 说明                                               |
| ---------- | ----------------------- | -------------------------------------------------- |
| id         | uuid PK                 |                                                    |
| documentId | uuid, index, FK CASCADE |                                                    |
| chunkIndex | int                     | 从 0 起                                            |
| content    | text                    | 分块文本                                           |
| embedding  | vector(1024) null       | HNSW 余弦索引 `idx_document_chunks_embedding_hnsw` |
| metadata   | jsonb null              | 固定策略记 `start` / `end`                         |
| createdAt  | timestamp               |                                                    |

**关键查询**

**Q1：文档列表**（服务 tech.api.md 的 GET /api/documents）— 无索引支撑，`findAndCount` 全表排序；个人规模（千级）可接受，过万行需 `createdAt` 与 `category` 索引，关键词需 `pg_trgm`

```sql
SELECT … FROM documents
WHERE category = $1 AND created_at BETWEEN $2 AND $3
  AND (title LIKE '%kw%' OR keywords LIKE '%kw%')
ORDER BY created_at DESC LIMIT 10 OFFSET 0
```

**Q2：向量检索**（服务 §5 场景 B）— 走 HNSW 余弦索引，千级分块毫秒；无预过滤

```sql
SELECT dc.id, dc.content, dc.embedding <=> $1::vector AS distance,
       d.id, d.title, d.category, d."sourceUrl"
FROM document_chunks dc JOIN documents d ON dc."documentId" = d.id
ORDER BY dc.embedding <=> $1::vector
LIMIT $2
```

## 5. 核心流程

### 场景 A：入库（网页 / 邮件正文 / 单个链接）

agent 先提取元数据，再调用入库工具；两次调用是独立的，元数据失败不会进入入库。

```mermaid
sequenceDiagram
    autonumber
    participant A as agent
    participant ME as DocumentMetadataExtract
    participant DS as DocumentStore
    participant EG as EmbeddingGenerate
    participant LLM as 自托管模型
    participant R as DocumentRepository
    participant PG as PostgreSQL

    A->>ME: content 或 rawFile
    ME->>LLM: chatContent(json, 前 8000 字符)
    LLM-->>ME: title / summary / keywords / category / metadata
    ME-->>A: 元数据
    A->>DS: document = 元数据 + rawFile
    DS->>DS: 读 workDir 全文, ContentChunk 段落切块
    DS->>EG: chunks
    EG->>LLM: embed(bge-m3, 每批 32)
    LLM-->>EG: embeddings
    EG-->>DS: embeddings
    rect rgba(128, 128, 128, 0.15)
        DS->>R: saveDocumentWithChunks(document, chunks)
        R->>PG: INSERT documents
        R->>PG: INSERT document_chunks
        PG-->>R: COMMIT
    end
    R-->>DS: documentId + chunkCount
    DS-->>A: documentId + chunkCount
```

**要点**：`rawFile` 优先于 `rawContent`；分块用 `content_chunk` 的默认参数；关键词容错；每一步发 `tool_progress` 事件供 UI 展示。

**异常**：`rawFile` 不在 workDir → 抛错；向量服务失败或超时（默认 60s）→ 抛错，不入库；事务内任一写失败 → 整体回滚；模型返回非 JSON → 元数据阶段抛错，不进入入库。

### 场景 B：语义检索

```mermaid
sequenceDiagram
    autonumber
    participant A as agent
    participant Q as DocumentSearch
    participant EG as EmbeddingGenerate
    participant LLM as 自托管模型
    participant R as DocumentRepository
    participant PG as PostgreSQL

    A->>Q: query, limit?, threshold?
    Q->>EG: query 作为单条 chunk
    EG->>LLM: embed(bge-m3)
    LLM-->>EG: embedding
    EG-->>Q: queryVector
    Q->>R: searchChunks(queryVector, limit)
    R->>PG: ORDER BY embedding 距离 LIMIT
    PG-->>R: rows(distance)
    R-->>Q: rows
    Q->>Q: similarity = 1 - distance, 按 threshold 过滤
    Q-->>A: results
```

**要点**：问题与分块用同一模型向量化，否则相似度无意义；`limit` 默认 10，`threshold` 默认不过滤。

**异常**：向量服务不可用 → 抛错；库为空 → 空结果，不报错。

### 场景 C：邮件页归档 → 会话 → agent

```mermaid
sequenceDiagram
    autonumber
    participant U as 用户
    participant EP as Emails 页
    participant EC as EmailController
    participant ES as EmailService
    participant CS as ConversationService
    participant A as agent

    U->>EP: 点"归档"
    EP->>EC: POST /api/email/archive/:id
    EC->>ES: archiveToConversation(emailId, userId)
    ES->>ES: markArchived, conversation.create(归档邮件: 主题)
    ES->>CS: startTurn(prompt) — void, 不等待
    ES-->>EC: emailId + conversationId
    EC-->>EP: 200
    Note over CS,A: 作业被调度器认领后执行
    CS->>A: /document_archive 归档邮件…
    A->>U: ask_user 全文 / 链接 / 取消
```

**要点**：邮件状态在 HTTP 返回前就置为 `archived`（表示"已交给 agent"，spec §5.2）；正文由 `htmlToMarkdown` 转换，仅在此处清洗；会话归入 `Email Archive` 分组。

**异常**：`archiveFlow` 被 `void` 调用，失败只记日志，HTTP 已返回 200——用户在会话里看到失败；邮件 ID 不存在 → `EmailNotFoundError`。

## 7. 非功能性设计

**性能与容量**：个人规模——千级文档、万级分块；HNSW 毫秒级；列表 `LIKE '%kw%'` 全表扫描可接受；向量按 32 条一批调用。

**一致性与并发**：单库单事务，无跨服务写；入库原子靠 `tx.transaction`；删除靠外键级联。没有并发归档守卫——同一来源并发归档会产生重复（spec §9 待办的一部分）。

**可用性**：向量或对话模型不可用时归档明确失败，不降级为无向量入库；HNSW 索引在启动时补建，库不可达则启动失败。

**安全**：登录即可读写全部（设计如此）；`rawFile` 读取限定在 `workDir` 内，由 `WorkspacePort` 负责。

## 9. 测试范围

- **必须覆盖**：事务回滚——分块写失败不留文档；级联删除；段落切块的尾块合并与长段切分；空原文被拒绝；检索的阈值过滤与 limit；元数据解析容错（非 JSON、关键词为字符串）；邮件归档入口创建会话并置状态。已有：`tests/server/modules/document/application/document.service.test.ts`、`tests/server/modules/agent/implementations/tools/DocumentStore/index.test.ts`。
- **不测与原因**：向量质量本身——取决于模型，属评测范畴，不是单元测试能断言的。

## 12. 风险与待确认

- **`sourceType` 类型与技能不一致**：类型只含 `web` / `file` / `text`，技能按 spec 写 `email`。值能落库（varchar），但 TS 类型与前端 `SOURCE_TYPE_COLORS` 都不认识它，列表没有颜色标签。要么扩类型，要么改技能。
- **无并发归档守卫**：见 §7。
- **`sourceUrl` 上限 2000 字符**：带长 query 的 URL 入库时会报错。
- **关键词 `LIKE '%x%'` 无索引**：个人规模无妨，库变大需 `pg_trgm` 或全文索引。
