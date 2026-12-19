# 对话生成 · 接口契约

> 负责人：EverSeen　更新：2026-12-19
> 所属方案：[tech.md](tech.md)
>
> 这是前后端（及所有调用方）之间的握手：先定契约，两侧再并行开发。基线写完整契约；变更只写新增或变化的接口，写变更后的完整定义。不复述 spec，不写实现。小节标题就是接口清单，不另设摘要。每个接口都有全量字段的出入参示例，不省略。

## 1. 接口定义

### 1.1 POST /api/chat/start/\:conversationId

- **用途**：发一条消息——建 turn 并入队，不等生成
- **鉴权**：登录且为会话本人；不是本人的会话与不存在回同一个 404
- **幂等**：按 `clientRequestId` 幂等——同一键再来返回原作业，`deduped = true`
- **模式**：同步返回；生成异步
- **调用方**：CLI（langvis-cli）

**请求**（全部字段）

| 字段            | 类型           | 必填 | 约束                                      | 说明                               |
| --------------- | -------------- | ---- | ----------------------------------------- | ---------------------------------- |
| role            | enum           | 是   | `user`                                    |                                    |
| content         | string         | 是   |                                           | 消息正文；`@文件` 引用在服务端展开 |
| attachments     | array \| null  | 否   | 元素 `{ filename, url, mimeType, size? }` |                                    |
| clientRequestId | string \| null | 否   | ≤ 64                                      | 幂等键，CLI 每次提交新生成         |

```json
{
  "role": "user",
  "content": "帮我看一下 src/server/modules/job 里的重连逻辑",
  "attachments": [
    {
      "filename": "reconnect.log",
      "url": "/api/files/f_01J8Z3K9Q1",
      "mimeType": "text/plain",
      "size": 2048
    }
  ],
  "clientRequestId": "req_01J8Z3K9Q2"
}
```

**响应**：201（全部字段）

```json
{
  "success": true,
  "messageId": "evt_01J8Z3K9Q3",
  "jobId": "job_01J8Z3K9Q4",
  "deduped": false
}
```

`messageId` 即本轮 `turnId`：作业被认领时它成为日志里 `user_input` 行的 id。排在别的作业后面时，响应之外还会经会话通道下发一帧 `queued`。

**错误**

| 码           | HTTP | 何时                                | 调用方该怎么办 |
| ------------ | ---- | ----------------------------------- | -------------- |
| Unauthorized | 401  | 未登录                              | 跳登录         |
| Not Found    | 404  | 会话不存在或不是本人的              | 不重试，提示   |
| Bad Request  | 400  | `content` 缺失、`role` 不在枚举内等 | 修正参数       |

```json
{ "error": "Unauthorized" }
```

```json
{
  "statusCode": 404,
  "message": "Conversation conv_01J8Z3K9Q0 not found",
  "error": "Not Found"
}
```

```json
{ "statusCode": 400, "message": "<ajv 校验错误文本>", "error": "Bad Request" }
```

### 1.2 POST /api/chat/cancel/\:conversationId

- **用途**：取消会话上所有活跃作业：排队中的直接取消，运行中的通知持有者中止
- **鉴权**：登录且为会话本人
- **幂等**：是——没有活跃作业也返回成功，重复取消无副作用
- **模式**：同步返回；中止异步
- **调用方**：CLI（Esc）；网页端

**请求**（全部字段，可为空对象）

| 字段      | 类型           | 必填 | 约束 | 说明                     |
| --------- | -------------- | ---- | ---- | ------------------------ |
| reason    | string \| null | 否   |      | 缺省 `Cancelled by user` |
| messageId | string \| null | 否   |      | 按消息取消时的消息 id    |

```json
{
  "reason": "Changed my mind",
  "messageId": "evt_01J8Z3K9Q3"
}
```

**响应**：201（全部字段）

```json
{ "success": true }
```

**错误**：401 `{"error":"Unauthorized"}`；404 `{"statusCode":404,"message":"Conversation … not found","error":"Not Found"}`。

### 1.3 POST /api/chat/retry/\:conversationId/\:turnId

- **用途**：对已终态的 turn 发起新 attempt
- **鉴权**：登录且为会话本人
- **幂等**：否——每次调用新建一个 attempt
- **模式**：同步返回；生成异步
- **调用方**：CLI

**请求**：只有路径参数，无 body——`conversationId` 会话 id，`turnId` = 发送时返回的 `messageId`

**响应**：201（全部字段）

```json
{
  "success": true,
  "jobId": "job_01J8Z3KB1",
  "attempt": 2
}
```

**错误**

| 码                            | HTTP | 何时                                                     | 调用方该怎么办   |
| ----------------------------- | ---- | -------------------------------------------------------- | ---------------- |
| Message not found             | 404  | `turnId` 不是本会话的一条提问；或会话不存在 / 不是本人的 | 刷新快照，不重试 |
| Turn not retryable            | 409  | `turnId` 不是最新一轮                                    | 不重试，刷新快照 |
| Run in flight / Duplicate run | 409  | 会话有运行中或排队中的作业                               | 等它结束再试     |

```json
{
  "statusCode": 404,
  "message": "Message evt_01J8Z3K9Q3 not found",
  "error": "Not Found"
}
```

```json
{
  "statusCode": 409,
  "message": "<Turn not retryable | Run in flight | Duplicate run 的说明>",
  "error": "Conflict"
}
```

### 1.4 GET /api/chat/session/\:conversationId

- **用途**：有没有在途作业——客户端据此决定是否挂流
- **鉴权**：登录且为会话本人
- **幂等**：是
- **模式**：同步
- **调用方**：CLI 低频轮询（每 20 秒）

**请求**：只有路径参数 `conversationId`

**响应**：200（全部字段）

```json
{
  "job": {
    "jobId": "job_01J8Z3K9Q4",
    "turnId": "evt_01J8Z3K9Q3",
    "status": "running",
    "attempt": 1,
    "owner": "lv-a-7f3e"
  }
}
```

```json
{ "job": null }
```

`owner` 是持有实例，仅 `running` 期间有意义。

**错误**：401 `{"error":"Unauthorized"}`；404 `{"statusCode":404,"message":"Conversation … not found","error":"Not Found"}`。

### 1.5 GET /api/chat/activate/\:conversationId

- **用途**：SSE——挂上会话的事件流，从游标之后补发
- **鉴权**：登录且为会话本人
- **幂等**：是——每条连接是独立观众
- **模式**：异步，长连接
- **调用方**：CLI（`useAgentStream` / `LangvisSSE`）

**请求**：查询参数（全部字段；两者都带才构成游标，缺一个视为没带）

| 字段     | 类型   | 必填 | 约束 | 说明                           |
| -------- | ------ | ---- | ---- | ------------------------------ |
| sinceJob | string | 否   | ≤ 64 | 游标指向的作业                 |
| sinceSeq | string | 否   | ≤ 64 | 已处理的最后一条 `seq`，开区间 |

```json
{ "sinceJob": "job_01J8Z3K9Q4", "sinceSeq": "17" }
```

**响应**：`text/event-stream`，`X-Accel-Buffering: no`。每帧是一行 `data: <json>`；保活是注释行 `: ping`。全部帧类型如下，一次完整回放长这样：

```text
data: {"type":"connected"}

data: {"type":"conversation_usage","used":42000,"total":128000}

data: {"type":"job","jobId":"job_01J8Z3K9Q4","turnId":"evt_01J8Z3K9Q3","status":"running","attempt":1}

data: {"type":"run_events","messageId":"evt_01J8Z3K9Q3","runId":"job_01J8Z3K9Q4","events":[{"type":"start","seq":1},{"type":"thought","content":"先看控制器…","seq":2},{"type":"text_chunk","content":"重连逻辑在…","seq":3},{"type":"final","seq":4}]}

data: {"type":"loop_usage","runId":"job_01J8Z3K9Q4","used":42000,"total":128000}

data: {"type":"queued","content":"下一条消息","assistantMessageId":"evt_01J8Z3KB2"}

data: {"type":"resync","reason":"stream trimmed below cursor"}

data: {"type":"idle_close"}

: ping
```

| 帧                   | 何时                    | 字段                                                                               |
| -------------------- | ----------------------- | ---------------------------------------------------------------------------------- |
| `connected`          | 建连后立即              | `type`；只在第一次建连触发界面 onOpen，重连不重复                                  |
| `conversation_usage` | 建连后、作业结束时      | `used`、`total`                                                                    |
| `job`                | 有在途作业              | `jobId`、`turnId`、`status`、`attempt`                                             |
| `queued`             | 自己排在别的作业后面    | `content`、`assistantMessageId`                                                    |
| `run_events`         | 事件流回放与尾随        | `messageId`、`runId`、`events[]`，每个事件带 `seq`                                 |
| `loop_usage`         | 引擎报告用量            | `runId`、`used`、`total`                                                           |
| `resync`             | 游标低于流头 / 流已过期 | `reason`：`stream trimmed below cursor` / `job stream expired`；客户端重拉快照重画 |
| `idle_close`         | 空闲满 10 分钟          | `type`；随后连接结束，客户端转轮询                                                 |

`run_events.events[]` 里的事件类型与字段：`start`（无）；`thought`（`content`）；`text_chunk`（`content`）；`tool_call`（`callId`、`toolName`、`toolArgs`）；`tool_progress`、`tool_result`（见 tools 的技术方案）；`upstream_retry`（`attempt`、`max`、`code`、`delayMs`）；`context_compacted`（`scope`、`beforeTokens`、`afterTokens`）；终态 `final`（无）/ `cancelled`（`reason`）/ `error`（`error`、`code?`）/ `interrupted`。终态帧一定是作业流上的最后一条。

**错误**：401、404 在响应头之前返回，body 同 1.4。
