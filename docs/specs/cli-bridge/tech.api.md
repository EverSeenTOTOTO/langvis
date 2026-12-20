# 终端与桥接 · 接口契约

> 负责人：EverSeen　更新：2026-12-20
> 所属方案：[tech.md](tech.md)
>
> 这是终端与服务端之间的握手在**终端侧**的那一半：终端发出哪些请求、什么时候发、带什么。响应形状以服务端的契约为准（每条都链过去），本文只写终端实际发出的请求体——它是从桥接的 `LangvisClient` 逐方法抄下来的，全字段、不省略。入站的 SSE 帧与翻译见 [终端桥接](../cli-bridge/tech.md) §5。
> 所有请求都带会话 cookie、`content-type: application/json`，30 秒超时；401 → `LangvisNotLoggedInError`；其他非 2xx → 带状态码与正文片段的错误。

## 1. 接口清单

### 1.1 登录与会话确认

| 触发                     | 请求                           | 说明                                                                                 |
| ------------------------ | ------------------------------ | ------------------------------------------------------------------------------------ |
| 启动，每次               | `GET /api/auth/get-session`    | 取登录用户邮箱并缓存；`null` 即未登录。契约见 [用户与登录](../user/tech.api.md) §1.4 |
| 启动，未登录且有环境变量 | `POST /api/auth/sign-in/email` | 契约见 [用户与登录](../user/tech.api.md) §1.1                                        |

```json
{ "email": "owner@example.com", "password": "correct-horse-battery" }
```

### 1.2 会话

契约见 [会话](../conversation/tech.api.md) §1.1–§1.8。

| 触发                        | 请求                                                  | 说明                                                                           |
| --------------------------- | ----------------------------------------------------- | ------------------------------------------------------------------------------ |
| 启动绑定、`/resume` 刷新    | `GET /api/conversation/workspace?workspacePath=<cwd>` | 按目录列会话；终端取第一个作为当前会话                                         |
| 启动绑定，目录下没有会话    | `POST /api/conversation`                              | 占位名 `New chat`；`config` 是审批档位种子                                     |
| 复用会话 / `/resume` / 重画 | `GET /api/conversation/:id/messages`                  | 历史快照 → 终端历史                                                            |
| `/clear`                    | `POST /api/conversation`                              | 新的空会话并换绑                                                               |
| 首条消息后改名              | `PUT /api/conversation/:id`                           | 全量 `id` + `name` + `config`（服务端 DTO 要全量，不能只传 name）              |
| 切审批档位 / 切模型         | `PUT /api/conversation/:id`                           | 同上；`config.approval.mode` / `config.model.modelId` 改在本地记录上再全量 PUT |
| `/resume` 删除              | `DELETE /api/conversation/:id`                        |                                                                                |
| `/rewind` 列表              | `GET /api/conversation/:id/turns`                     | 回退点 = 用户消息，新到旧                                                      |
| `/rewind` 执行              | `POST /api/conversation/:id/rewind/:messageId`        | 截断该消息起的对话，不动文件                                                   |

```json
{
  "name": "New chat",
  "config": { "approval": { "mode": "default" } },
  "workspacePath": "/home/me/project"
}
```

```json
{
  "id": "conv_01J8Z3K9T7",
  "name": "修一下重连逻辑",
  "config": {
    "approval": { "mode": "auto" },
    "model": { "modelId": "localhost:qwen3.6-27b" }
  }
}
```

### 1.3 对话

契约见 [作业](../jobs/tech.api.md) §1.1–§1.5。

| 触发         | 请求                                                         | 说明                                                                                    |
| ------------ | ------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| 发消息       | `POST /api/chat/start/:conversationId`                       | `clientRequestId` 是终端生成的幂等键（UUID）；响应的 `messageId` 即 `streamId`          |
| 空闲轮询     | `GET /api/chat/session/:conversationId`                      | 每 20 秒；有在途作业则重新挂流                                                          |
| 取消         | `POST /api/chat/cancel/:conversationId`                      | 尽力而为；404 当作终态                                                                  |
| `/retry`     | `POST /api/chat/retry/:conversationId/:turnId`               | 对已终态的轮次开新尝试                                                                  |
| 订阅（挂流） | `GET /api/chat/activate/:conversationId[?sinceJob&sinceSeq]` | SSE，`accept: text/event-stream`；帧与续传见 [作业](../jobs/tech.api.md) §1.5 与桥接 §5 |

```json
{
  "conversationId": "conv_01J8Z3K9T7",
  "role": "user",
  "content": "帮我看看重连逻辑",
  "clientRequestId": "6f1a9406-0c7a-4a3e-9a52-2d1f5b8e7c11"
}
```

### 1.4 表单（人机协同）

契约见 [人机协同](../hitl/tech.api.md) §1.1。`runId` 来自事件的 `_meta`，`requestId` 是表单请求的 id（`callId`）。

| 触发     | 请求                                                                         |
| -------- | ---------------------------------------------------------------------------- |
| 提交表单 | `POST /api/human-input/:runId`，`action: submit`，带 `requestId`             |
| 放弃表单 | `POST /api/human-input/:runId`，`action: cancel`，`data: {}`，带 `requestId` |

```json
{
  "runId": "run_01J8Z3K9T1",
  "data": { "q1": "是", "q2": ["a", "b"] },
  "action": "submit",
  "requestId": "tc_01J8Z3K9T2"
}
```

```json
{
  "runId": "run_01J8Z3K9T1",
  "data": {},
  "action": "cancel",
  "requestId": "tc_01J8Z3K9T2"
}
```

### 1.5 配置面

| 触发         | 请求                             | 说明                                                                                               |
| ------------ | -------------------------------- | -------------------------------------------------------------------------------------------------- |
| 启动预热     | `GET /api/models/?type=chat`     | 分组模型 → `ModelDefinition` 集（`/model` 对话框）。契约见 [用户与登录](../user/tech.api.md) §1.8  |
| 启动预热     | `GET /api/agent/skills`          | 技能列表 → `SkillDefinition` 集（`/skills`）；`/api/agent/`（配置 schema）在桥接里有方法但无调用方 |
| 语音回复播放 | `GET /api/files/play/<filePath>` | 下载到临时文件后播放。契约见 [文件存储](../file/tech.api.md) §1.3                                  |

## 2. 通用约定

- **幂等**：只有发消息带幂等键（`clientRequestId`）；其余 POST（取消、重试、回退、表单）靠服务端的状态守卫，重发不重复生效。
- **全量 PUT**：会话更新是全量 `id` + `name` + `config`，服务端 DTO `additionalProperties: false`——本地记录里多出的字段（如已退场的分组）会被 400，桥接的 `updateConversation` 只送这三项。
- **超时与失败**：30 秒；SSE 的 30 秒只约束建连；失败一律抛错给调用方显示，终端不自动重试任何请求（重连只针对流）。
- **没有的调用**：终端不调上传、不调文件列表、不调用户查询；终端对服务端的全部认识就是上面这些。
