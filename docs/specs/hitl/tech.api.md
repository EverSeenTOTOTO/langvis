# 人机回环 · 接口契约

> 负责人：EverSeen　更新：2026-12-19
> 所属方案：[tech.md](tech.md)
>
> 这是前后端（及所有调用方）之间的握手：先定契约，两侧再并行开发。基线写完整契约；变更只写新增或变化的接口，写变更后的完整定义。不复述 spec，不写实现。小节标题就是接口清单，不另设摘要。每个接口都有全量字段的出入参示例，不省略。

## 1. 接口定义

### 1.1 POST /api/human-input/\:runId

- **用途**：提交一张表单的答案，或放弃它——唤醒等待中的 run
- **鉴权**：登录且为作业本人（归属跟会话走）；不是本人的与不存在回同一个 404
- **幂等**：否——重复提交返回 400 `already_submitted`
- **模式**：同步返回；run 唤醒异步
- **调用方**：CLI（表单提交 / 放弃）

**请求**（全部字段；body 可为空对象，`action` 缺省为 `submit`）

| 字段      | 类型           | 必填 | 约束                | 说明                                               |
| --------- | -------------- | ---- | ------------------- | -------------------------------------------------- |
| runId     | string \| null | 否   |                     | 客户端习惯带的冗余字段，以 URL 参数为准            |
| data      | object \| null | 否   | 任意键值            | 表单答案；审批场景下是确认/拒绝的选择              |
| action    | enum \| null   | 否   | `submit` / `cancel` | 缺省 `submit`；`cancel` = 用户拒绝                 |
| requestId | string \| null | 否   |                     | 回答子 agent 上报的请求时必带；格式 `父调用#子run` |

```json
{
  "runId": "job_01J8Z3K9Q4",
  "data": { "choice": "approve", "note": "只允许改 src/ 下的文件" },
  "action": "submit",
  "requestId": "tc_01J8Z3K9P1#job_01J8Z3K9C2"
}
```

**响应**：200（全部字段）

```json
{ "success": true }
```

**错误**

| 码                           | HTTP | 何时                                                           | 调用方该怎么办             |
| ---------------------------- | ---- | -------------------------------------------------------------- | -------------------------- |
| Unauthorized                 | 401  | 未登录                                                         | 跳登录                     |
| Request not found or expired | 404  | 作业不存在、不是本人的、不在运行、租约过期、持有实例 3s 无应答 | 刷新状态；不要重试同一提交 |
| Request already submitted    | 400  | 这张表单已经提交过                                             | 不重试                     |

```json
{ "error": "Unauthorized" }
```

```json
{ "success": false, "error": "Request not found or expired" }
```

```json
{ "success": false, "error": "Request already submitted" }
```

### 1.2 GET /api/human-input/\:runId

- **用途**：查询等待状态——页面刷新或重连后恢复表单用
- **鉴权**：登录且为作业本人
- **幂等**：是
- **模式**：同步
- **调用方**：CLI

**请求**：路径参数 `runId`；查询参数（全部字段）

| 字段      | 类型   | 必填 | 约束 | 说明                                            |
| --------- | ------ | ---- | ---- | ----------------------------------------------- |
| requestId | string | 否   |      | 查子 agent 上报的某条请求；缺省查作业自己的提问 |

```json
{ "requestId": "tc_01J8Z3K9P1#job_01J8Z3K9C2" }
```

**响应**：200（全部字段）——在等待时：

```json
{
  "exists": true,
  "submitted": false,
  "message": "要执行 `rm -rf dist`，是否允许？",
  "schema": {
    "type": "object",
    "properties": {
      "choice": { "type": "string", "enum": ["approve", "reject"] }
    }
  }
}
```

不在等待时：

```json
{ "exists": false }
```

**错误**：401、404 的 body 同 1.1。
