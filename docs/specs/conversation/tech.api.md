# 会话 · 接口契约

> 负责人：EverSeen　更新：2026-12-19
> 所属方案：[tech.md](tech.md)
>
> 这是前后端（及所有调用方）之间的握手：先定契约，两侧再并行开发。基线写完整契约；变更只写新增或变化的接口，写变更后的完整定义。不复述 spec，不写实现。小节标题就是接口清单，不另设摘要。每个接口都有全量字段的出入参示例，不省略。所有接口：未登录 401 `{"error":"Unauthorized"}`；不是本人的与不存在回同一个 404 `{"error":"Conversation not found"}`（分组为 `{"error":"Conversation group not found"}`）。

## 1. 接口定义

### 1.1 POST /api/conversation

- **用途**：创建会话
- **鉴权**：登录；归属当前用户
- **幂等**：否
- **模式**：同步
- **调用方**：CLI（新目录首次启动）、网页端、`EmailService`（邮件归档，经服务而非 HTTP）

**请求**（全部字段）

| 字段          | 类型           | 必填 | 约束                   | 说明                               |
| ------------- | -------------- | ---- | ---------------------- | ---------------------------------- |
| name          | string         | 是   | 1–100                  | 新会话占位 `New chat`              |
| config        | object         | 是   | 自由对象，已知键见示例 | 会话配置                           |
| groupId       | string \| null | 否   |                        | 按所属分组；不给则进 `Ungrouped`   |
| groupName     | string         | 否   |                        | 按名称查找或创建分组               |
| workspacePath | string \| null | 否   |                        | CLI 传 cwd；不给则系统生成临时目录 |

```json
{
  "name": "New chat",
  "config": {
    "model": { "modelId": "qwen3.5" },
    "tools": { "preset": "coding" },
    "approval": { "mode": "default" },
    "context": { "threshold": null, "toolOutputCap": null, "modelId": null }
  },
  "groupId": null,
  "groupName": null,
  "workspacePath": "/home/me/repos/langvis"
}
```

**响应**：201（全部字段）

```json
{
  "id": "conv_01J8Z3K9T1",
  "name": "New chat",
  "config": {
    "model": { "modelId": "qwen3.5" },
    "tools": { "preset": "coding" },
    "approval": { "mode": "default" },
    "context": { "threshold": null, "toolOutputCap": null, "modelId": null }
  },
  "groupId": "convgrp_01J8Z3K9T0",
  "order": 100,
  "userId": "7c1f2b0e-3a4d-4c5e-9f6a-1b2c3d4e5f60",
  "workspacePath": "/home/me/repos/langvis",
  "createdAt": "2026-12-19T06:30:00.000Z"
}
```

**错误**：400 `{"statusCode":400,"message":"<ajv 校验错误文本>","error":"Bad Request"}`。

### 1.2 GET /api/conversation/workspace

- **用途**：按工作目录列出本人的会话（CLI 启动时选最新的一个）
- **鉴权**：登录
- **幂等**：是
- **模式**：同步
- **调用方**：CLI

**请求**：查询参数（全部字段）

| 字段          | 类型   | 必填 | 约束     | 说明     |
| ------------- | ------ | ---- | -------- | -------- |
| workspacePath | string | 是   | ≥ 1 字符 | 工作目录 |

```json
{ "workspacePath": "/home/me/repos/langvis" }
```

**响应**：200（全部字段）

```json
{
  "conversations": [
    {
      "id": "conv_01J8Z3K9T1",
      "name": "重连逻辑梳理",
      "config": { "model": { "modelId": "qwen3.5" } },
      "groupId": "convgrp_01J8Z3K9T0",
      "order": 100,
      "userId": "7c1f2b0e-3a4d-4c5e-9f6a-1b2c3d4e5f60",
      "workspacePath": "/home/me/repos/langvis",
      "createdAt": "2026-12-19T06:30:00.000Z",
      "messageCount": 12,
      "lastUserMessage": "帮我看一下 src/server/modules/job 里的重连逻辑"
    }
  ]
}
```

### 1.3 GET /api/conversation/\:id

- **用途**：会话详情
- **鉴权**：登录且为本人
- **幂等**：是
- **模式**：同步
- **调用方**：CLI、网页端

**请求**：只有路径参数 `id`

**响应**：200——同 1.1 的响应对象（全部字段）

```json
{
  "id": "conv_01J8Z3K9T1",
  "name": "重连逻辑梳理",
  "config": { "model": { "modelId": "qwen3.5" } },
  "groupId": "convgrp_01J8Z3K9T0",
  "order": 100,
  "userId": "7c1f2b0e-3a4d-4c5e-9f6a-1b2c3d4e5f60",
  "workspacePath": "/home/me/repos/langvis",
  "createdAt": "2026-12-19T06:30:00.000Z"
}
```

### 1.4 PUT /api/conversation/\:id

- **用途**：修改名称、配置、分组
- **鉴权**：登录且为本人
- **幂等**：是
- **模式**：同步
- **调用方**：CLI（首条消息后改摘要名）

**请求**（全部字段）

| 字段      | 类型           | 必填 | 约束   | 说明 |
| --------- | -------------- | ---- | ------ | ---- |
| name      | string         | 是   | 1–100  |      |
| config    | object         | 是   | 同 1.1 |      |
| groupId   | string \| null | 否   |        |      |
| groupName | string         | 否   |        |      |

```json
{
  "name": "重连逻辑梳理",
  "config": { "model": { "modelId": "qwen3.5" } },
  "groupId": null,
  "groupName": null
}
```

**响应**：200——更新后的会话对象，字段同 1.1。

### 1.5 DELETE /api/conversation/\:id

- **用途**：删除会话（含历史与作业记录）
- **鉴权**：登录且为本人
- **幂等**：否——第二次 404
- **模式**：同步
- **调用方**：CLI、网页端

**请求**：只有路径参数 `id`

**响应**：200

```json
{ "success": true }
```

### 1.6 POST /api/conversation/\:id/rewind/\:messageId

- **用途**：从某条提问起回退——截断记录并删掉对应作业行，不动文件
- **鉴权**：登录且为本人
- **幂等**：否——第二次 404（锚点已不存在）
- **模式**：同步
- **调用方**：CLI

**请求**：只有路径参数 `id`、`messageId`（= 发送时返回的 `messageId`）

**响应**：200（全部字段）

```json
{
  "id": "conv_01J8Z3K9T1",
  "messageId": "evt_01J8Z3K9Q3",
  "restored": true,
  "deletedMessages": 6
}
```

**错误**

| 码                     | HTTP | 何时                             | 调用方该怎么办   |
| ---------------------- | ---- | -------------------------------- | ---------------- |
| Conversation not found | 404  | 会话不存在 / 不是本人的          | 刷新             |
| Message not found      | 404  | `messageId` 不是本会话的一条提问 | 刷新轮次列表     |
| Run in flight          | 409  | 会话有运行中的作业               | 等它结束或先取消 |

```json
{
  "statusCode": 409,
  "message": "Run in flight for conversation conv_01J8Z3K9T1",
  "error": "Conflict"
}
```

### 1.7 GET /api/conversation/\:id/messages

- **用途**：历史快照——气泡列表（含排队中的轮次）
- **鉴权**：登录且为本人
- **幂等**：是
- **模式**：同步
- **调用方**：CLI（进入会话、重连重画）

**请求**：只有路径参数 `id`

**响应**：200（全部字段；`status` 仅在途/排队时带，`partial` 仅半截回答带）

```json
[
  {
    "id": "evt_01J8Z3K9Q3",
    "role": "user",
    "content": "帮我看一下 src/server/modules/job 里的重连逻辑",
    "createdAt": "2026-12-19T06:31:00.000Z"
  },
  {
    "id": "evt_01J8Z3KA1",
    "role": "assistant",
    "content": "重连逻辑在 JobStreamer 里，分五种情况……",
    "createdAt": "2026-12-19T06:31:20.000Z"
  },
  {
    "id": "evt_01J8Z3KB2",
    "role": "user",
    "content": "那流过期了呢？",
    "createdAt": "2026-12-19T06:32:00.000Z",
    "status": "pending"
  },
  {
    "id": "evt_01J8Z3KC4",
    "role": "assistant",
    "content": "流过期后服务端会要求重画……",
    "createdAt": "2026-12-19T06:32:30.000Z",
    "status": "interrupted",
    "partial": true
  }
]
```

### 1.8 GET /api/conversation/\:id/turns

- **用途**：轮次列表——每条提问的摘要，新的在前，供回退选择
- **鉴权**：登录且为本人
- **幂等**：是
- **模式**：同步
- **调用方**：CLI

**请求**：只有路径参数 `id`

**响应**：200（全部字段）

```json
{
  "turns": [
    {
      "messageId": "evt_01J8Z3KB2",
      "createdAt": "2026-12-19T06:32:00.000Z",
      "userPreview": "那流过期了呢？"
    },
    {
      "messageId": "evt_01J8Z3K9Q3",
      "createdAt": "2026-12-19T06:31:00.000Z",
      "userPreview": "帮我看一下 src/server/modules/job 里的重连逻辑"
    }
  ]
}
```

### 1.9 POST /api/conversation-group

- **用途**：创建分组
- **鉴权**：登录；归属当前用户
- **幂等**：否
- **模式**：同步
- **调用方**：旧客户端；系统内部（`groupName` 建会话时按名查找或创建）

**请求**（全部字段）

| 字段 | 类型   | 必填 | 约束  | 说明                 |
| ---- | ------ | ---- | ----- | -------------------- |
| name | string | 是   | 1–100 | `Ungrouped` 为保留名 |

```json
{ "name": "项目 A" }
```

**响应**：201（全部字段）

```json
{
  "id": "convgrp_01J8Z3K9T5",
  "name": "项目 A",
  "order": 300,
  "userId": "7c1f2b0e-3a4d-4c5e-9f6a-1b2c3d4e5f60",
  "createdAt": "2026-12-19T06:40:00.000Z",
  "conversations": []
}
```

### 1.10 GET /api/conversation-group

- **用途**：本人的全部分组及其会话
- **鉴权**：登录
- **幂等**：是
- **模式**：同步
- **调用方**：旧客户端

**请求**：无

**响应**：200（全部字段）

```json
[
  {
    "id": "convgrp_01J8Z3K9T0",
    "name": "Ungrouped",
    "order": 100,
    "userId": "7c1f2b0e-3a4d-4c5e-9f6a-1b2c3d4e5f60",
    "createdAt": "2026-12-19T06:30:00.000Z",
    "conversations": [
      {
        "id": "conv_01J8Z3K9T1",
        "name": "重连逻辑梳理",
        "config": { "model": { "modelId": "qwen3.5" } },
        "groupId": "convgrp_01J8Z3K9T0",
        "order": 100,
        "userId": "7c1f2b0e-3a4d-4c5e-9f6a-1b2c3d4e5f60",
        "workspacePath": "/home/me/repos/langvis",
        "createdAt": "2026-12-19T06:30:00.000Z"
      }
    ]
  }
]
```

### 1.11 PUT /api/conversation-group/\:id

- **用途**：改分组名
- **鉴权**：登录且为本人
- **幂等**：是
- **模式**：同步
- **调用方**：旧客户端

**请求**（全部字段）

| 字段 | 类型   | 必填 | 约束  | 说明           |
| ---- | ------ | ---- | ----- | -------------- |
| id   | string | 是   |       | 与路径参数一致 |
| name | string | 是   | 1–100 |                |

```json
{ "id": "convgrp_01J8Z3K9T5", "name": "项目 A（归档）" }
```

**响应**：200——更新后的分组对象，字段同 1.9（含 `conversations`）。

### 1.12 DELETE /api/conversation-group/\:id

- **用途**：删除分组，级联删除其下全部会话
- **鉴权**：登录且为本人
- **幂等**：否——第二次 404
- **模式**：同步
- **调用方**：旧客户端

**请求**：只有路径参数 `id`

**响应**：200（全部字段）

```json
{
  "success": true,
  "deletedConversationIds": ["conv_01J8Z3K9T1", "conv_01J8Z3K9T2"]
}
```

### 1.13 POST /api/conversation-group/reorder

- **用途**：分组间排序
- **鉴权**：登录且为本人
- **幂等**：是
- **模式**：同步
- **调用方**：旧客户端

**请求**（全部字段）

| 字段  | 类型  | 必填 | 约束                                | 说明 |
| ----- | ----- | ---- | ----------------------------------- | ---- |
| items | array | 是   | 元素 `{ id, type: 'group', order }` |      |

```json
{
  "items": [
    { "id": "convgrp_01J8Z3K9T5", "type": "group", "order": 100 },
    { "id": "convgrp_01J8Z3K9T0", "type": "group", "order": 200 }
  ]
}
```

**响应**：200 `{ "success": true }`

### 1.14 POST /api/conversation-group/reorder-conversations

- **用途**：组内会话排序
- **鉴权**：登录且为本人
- **幂等**：是
- **模式**：同步
- **调用方**：旧客户端

**请求**（全部字段）

| 字段    | 类型   | 必填 | 约束                 | 说明 |
| ------- | ------ | ---- | -------------------- | ---- |
| groupId | string | 是   |                      |      |
| items   | array  | 是   | 元素 `{ id, order }` |      |

```json
{
  "groupId": "convgrp_01J8Z3K9T0",
  "items": [
    { "id": "conv_01J8Z3K9T1", "order": 100 },
    { "id": "conv_01J8Z3K9T2", "order": 200 }
  ]
}
```

**响应**：200 `{ "success": true }`
