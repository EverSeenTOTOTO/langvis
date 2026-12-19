# 邮件收件箱 · 接口契约

> 负责人：EverSeen　更新：2026-12-19
> 所属方案：[tech.md](tech.md)
>
> 这是前后端（及所有调用方）之间的握手：先定契约，两侧再并行开发。基线写完整契约；变更只写新增或变化的接口，写变更后的完整定义。不复述 spec，不写实现。小节标题就是接口清单，不另设摘要。每个接口都有全量字段的出入参示例，不省略。所有错误响应都是 JSON；`code` 只在领域错误（`ExceptionBase`）里出现。

## 1. 接口定义

**邮件列表项**（`GET /api/emails` 的 `items`——不含正文与邮件头，正文只在打开详情时拉）

| 字段            | 类型                     | 说明                             |
| --------------- | ------------------------ | -------------------------------- |
| id              | string                   | `mail_` 前缀                     |
| messageId       | string                   | 邮件的 Message-ID                |
| from            | string                   | 发件人地址（第一个）             |
| fromName        | string \| null           | 发件人显示名                     |
| to              | string                   | 收件人地址（第一个）             |
| subject         | string                   | 主题；缺失为空串                 |
| sentAt          | string (ISO8601)         | 邮件头的发送时间；缺失用入库时刻 |
| receivedAt      | string (ISO8601)         | 入库时刻                         |
| createdAt       | string (ISO8601)         | 入库时刻（与 receivedAt 同值）   |
| attachmentCount | integer                  | 附件数量                         |
| attachmentNames | string[] \| null         | 附件文件名；无附件为 null        |
| status          | string                   | `unarchived` / `archived`        |
| archivedAt      | string (ISO8601) \| null | 点归档的时刻；再次归档会更新     |

```json
{
  "id": "mail_01J8Z3K9T1",
  "messageId": "<CAD7x=8Z3K9T1@mail.qq.com>",
  "from": "newsletter@example.com",
  "fromName": "Node Weekly",
  "to": "inbox@example.com",
  "subject": "Fw:Node Weekly #560",
  "sentAt": "2026-12-19T06:30:00.000Z",
  "receivedAt": "2026-12-19T06:30:05.000Z",
  "createdAt": "2026-12-19T06:30:05.000Z",
  "attachmentCount": 0,
  "attachmentNames": null,
  "status": "unarchived",
  "archivedAt": null
}
```

**邮件详情**（`GET /api/emails/:id`）= 列表项的全部字段，再加下面两个

| 字段     | 类型           | 说明                                                                 |
| -------- | -------------- | -------------------------------------------------------------------- |
| content  | string         | 清洗后的 HTML 正文；无 HTML 时为纯文本                               |
| metadata | object \| null | `{ "raw": { "headers": { "<头名>": "<值>" } } }`；原始 MIME 不在其中 |

```json
{
  "id": "mail_01J8Z3K9T1",
  "messageId": "<CAD7x=8Z3K9T1@mail.qq.com>",
  "from": "newsletter@example.com",
  "fromName": "Node Weekly",
  "to": "inbox@example.com",
  "subject": "Fw:Node Weekly #560",
  "sentAt": "2026-12-19T06:30:00.000Z",
  "receivedAt": "2026-12-19T06:30:05.000Z",
  "createdAt": "2026-12-19T06:30:05.000Z",
  "attachmentCount": 0,
  "attachmentNames": null,
  "status": "unarchived",
  "archivedAt": null,
  "content": "<h1>Node Weekly</h1><p>Issue #560 …</p>",
  "metadata": {
    "raw": {
      "headers": {
        "from": "Node Weekly <newsletter@example.com>",
        "subject": "Fw:Node Weekly #560"
      }
    }
  }
}
```

### 1.1 POST /api/emails/inbound

- **用途**：收信脚本把一封原始邮件推送给 langvis 入库
- **鉴权**：不走登录；请求头 `X-Inbound-Secret` 必须与服务端 `VITE_INBOUND_SECRET` 一致（服务端未配置密钥时一律 401）
- **幂等**：邮件的 Message-ID——同一封重复推送返回成功但不新增，响应里没有 `id`
- **模式**：同步（解析完成后才回；最多等 30 秒）
- **调用方**：服务器上的收信脚本 `/opt/mail-handler/inbound.sh`（tech.md §3）

**请求**（全部字段；请求头 `X-Inbound-Secret: <共享密钥>`、`Content-Type: application/json`）

| 字段 | 类型   | 必填 | 约束 | 说明                                       |
| ---- | ------ | ---- | ---- | ------------------------------------------ |
| raw  | string | 是   |      | 原始邮件全文（MIME）；缺失按解析失败回 500 |

```json
{
  "raw": "From: Node Weekly <newsletter@example.com>\r\nTo: inbox@example.com\r\nSubject: Fw:Node Weekly #560\r\nDate: Fri, 19 Dec 2026 06:30:00 +0000\r\nMessage-ID: <CAD7x=8Z3K9T1@mail.qq.com>\r\nContent-Type: text/html; charset=utf-8\r\n\r\n<h1>Node Weekly</h1><p>Issue #560 …</p>"
}
```

**响应**：200（全部字段）

```json
{ "success": true, "id": "mail_01J8Z3K9T1" }
```

同一封重复推送：200，没有 `id`

```json
{ "success": true }
```

**错误**

| HTTP | 何时                               | 调用方该怎么办                                            |
| ---- | ---------------------------------- | --------------------------------------------------------- |
| 401  | 密钥缺失、不符，或服务端未配置密钥 | 核对服务器脚本配置与服务端 `.env`；不重试                 |
| 500  | 解析失败、超过 30 秒、落库失败     | 这封信丢失（不重投、不退信，spec §2）；查服务端日志找原因 |

```json
{ "error": "Unauthorized" }
```

```json
{ "error": "Email parsing timeout after 30s" }
```

### 1.2 GET /api/emails

- **用途**：收件箱列表，按发送时间新到旧，分页；只返回列表字段，不带正文
- **鉴权**：登录（任何登录用户看到同一个收件箱）
- **幂等**：是
- **模式**：同步
- **调用方**：邮件页（tech.frontend.md §3.1）

**请求**（查询参数，全部可选；筛选之间是 AND）

| 字段      | 类型    | 必填 | 约束                        | 说明                                 |
| --------- | ------- | ---- | --------------------------- | ------------------------------------ |
| from      | string  | 否   |                             | 发件人包含该子串（不区分大小写）     |
| subject   | string  | 否   |                             | 主题包含该子串（不区分大小写）       |
| startDate | string  | 否   | ISO8601 日期时间            | 发送时间 ≥ 此值（与 endDate 成对）   |
| endDate   | string  | 否   | ISO8601 日期时间            | 发送时间 ≤ 此值（与 startDate 成对） |
| status    | string  | 否   | `unarchived` / `archived`   | 归档状态                             |
| page      | integer | 否   | ≥ 1，默认 1                 | 页码                                 |
| pageSize  | integer | 否   | 1–100，默认 20（页面传 10） | 每页条数                             |

```json
{
  "from": "newsletter",
  "subject": "Weekly",
  "startDate": "2026-12-01T00:00:00.000Z",
  "endDate": "2026-12-19T23:59:59.000Z",
  "status": "unarchived",
  "page": 1,
  "pageSize": 10
}
```

**响应**：200（全部字段；`items` 的每一项是 §1 开头的邮件列表项——不含正文与邮件头）

```json
{
  "items": [
    {
      "id": "mail_01J8Z3K9T1",
      "messageId": "<CAD7x=8Z3K9T1@mail.qq.com>",
      "from": "newsletter@example.com",
      "fromName": "Node Weekly",
      "to": "inbox@example.com",
      "subject": "Fw:Node Weekly #560",
      "sentAt": "2026-12-19T06:30:00.000Z",
      "receivedAt": "2026-12-19T06:30:05.000Z",
      "createdAt": "2026-12-19T06:30:05.000Z",
      "attachmentCount": 0,
      "attachmentNames": null,
      "status": "unarchived",
      "archivedAt": null
    }
  ],
  "total": 1,
  "page": 1,
  "pageSize": 10
}
```

**错误**：400 `{"statusCode":400,"message":"<ajv 校验错误文本>","error":"Bad Request"}`（查询参数不合法）；500 `{"error":"Internal Server Error"}`。

### 1.3 GET /api/emails/\:id

- **用途**：邮件详情
- **鉴权**：登录
- **幂等**：是
- **模式**：同步
- **调用方**：邮件页（tech.frontend.md §3.1）

**请求**：只有路径参数 `id`，无 body。

**响应**：200——邮件详情（全部字段，形状同 §1 开头的邮件详情）。

**错误**

| HTTP | 何时       | 调用方该怎么办   |
| ---- | ---------- | ---------------- |
| 404  | 邮件不存在 | 不重试，提示用户 |

```json
{ "error": "Email not found" }
```

### 1.4 DELETE /api/emails/\:id

- **用途**：删除一封邮件（不可恢复；不影响已归档进文档库的内容）
- **鉴权**：登录
- **幂等**：否——第二次 404
- **模式**：同步
- **调用方**：邮件页（tech.frontend.md §3.1）

**请求**：只有路径参数 `id`，无 body。

**响应**：200

```json
{ "success": true }
```

**错误**：404 `{"error":"Email not found"}`（同 §1.3）。

### 1.5 POST /api/emails/archive/\:id

- **用途**：把一封邮件交给 agent 归档：标记已归档，创建归档会话并起一轮生成；响应不等 agent
- **鉴权**：登录——归档会话归该用户
- **幂等**：否——每次调用都新建一个归档会话并更新 `archivedAt`
- **模式**：同步（会话建好、turn 入队即回）
- **调用方**：邮件页（tech.frontend.md §3.1）

**请求**：只有路径参数 `id`，无 body。

**响应**：200（全部字段）

| 字段           | 类型   | 说明                     |
| -------------- | ------ | ------------------------ |
| conversationId | string | 归档会话的 id（`conv_`） |

```json
{ "conversationId": "conv_01J8Z3K9T7" }
```

**错误**

| HTTP | 何时             | 调用方该怎么办                   |
| ---- | ---------------- | -------------------------------- |
| 404  | 邮件不存在       | 刷新列表，不重试                 |
| 500  | 建会话或入队失败 | 状态可能已置为已归档；刷新后查看 |

```json
{ "error": "Email mail_01J8Z3K9T1 not found", "code": "EMAIL_NOT_FOUND" }
```

```json
{ "error": "Internal Server Error" }
```
