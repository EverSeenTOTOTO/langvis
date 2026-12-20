# 可观测性 · 接口契约

> 负责人：EverSeen　更新：2026-12-20
> 所属方案：[tech.md](tech.md)
>
> 这是所有调用方（负责人、外部 agent、日后的 langvis 自省工具）与读接口之间的握手。基线写完整契约；变更只写新增或变化的接口，写变更后的完整定义。不复述 spec，不写实现。小节标题就是接口清单，不另设摘要。每个接口都有全量字段的出入参示例，不省略。

## 1. 接口定义

所有接口在 `/api/observability` 下，只读。鉴权沿用项目的全局 `AuthGuard`（cookie 会话）与归属规则：按会话或运行寻址的，不是本人的与不存在回同一个 404；列表、统计与健康快照只含本人会话的数据。时间一律 ISO8601 UTC，时长一律毫秒，token 数一律整数。每个响应都带 `X-Request-Id` 头——那是调用方自己的追踪标识，报问题时引用它。

### 1.1 GET /api/observability/runs

- **用途**：按条件列运行，每条一个摘要
- **鉴权**：登录用户；只返回本人会话的运行
- **幂等**：是
- **模式**：同步
- **调用方**：外部 agent（第 2–4 步）、负责人（curl / CLI）、langvis 自省工具（第 5 步）

**请求**：查询参数（全部字段，全部可选）

| 字段           | 类型            | 必填 | 约束                                                                                | 说明                                       |
| -------------- | --------------- | ---- | ----------------------------------------------------------------------------------- | ------------------------------------------ |
| conversationId | string \| null  | 否   | 16 字符                                                                             | 按会话过滤                                 |
| turnId         | string \| null  | 否   | 16 字符                                                                             | 按轮次过滤（含该轮全部作业与子运行）       |
| traceId        | string \| null  | 否   | ≤ 64 字符                                                                           | 按创建它的请求的追踪标识过滤               |
| rootJobId      | string \| null  | 否   | 16 字符                                                                             | 按根作业过滤（含全部子运行）               |
| status         | enum \| null    | 否   | `running` / `completed` / `guard_answered` / `cancelled` / `failed` / `interrupted` | 结束状态                                   |
| modelId        | string \| null  | 否   |                                                                                     | 服务商模型标识，如 `localhost:qwen3.5-9b`  |
| source         | enum \| null    | 否   | `cli` / `web` / `email`                                                             | 会话来源                                   |
| preset         | string \| null  | 否   |                                                                                     | 能力预设                                   |
| workdirType    | enum \| null    | 否   | `repo` / `archive` / `temp` / `other`                                               | 工作目录类型                               |
| serviceVersion | string \| null  | 否   |                                                                                     | 服务版本（代码提交号）                     |
| endedAfter     | string \| null  | 否   | ISO8601                                                                             | 结束时间下限（含）；在途的运行按开始时间算 |
| endedBefore    | string \| null  | 否   | ISO8601                                                                             | 结束时间上限（不含）；在途的同上           |
| page           | integer \| null | 否   | ≥ 1，默认 1                                                                         |                                            |
| pageSize       | integer \| null | 否   | 1–100，默认 50                                                                      |                                            |

```json
{
  "conversationId": "conv_01J8Z3K9Q0",
  "turnId": null,
  "traceId": null,
  "rootJobId": null,
  "status": "failed",
  "modelId": null,
  "source": null,
  "preset": null,
  "workdirType": null,
  "serviceVersion": null,
  "endedAfter": "2026-12-12T00:00:00.000Z",
  "endedBefore": "2026-12-19T00:00:00.000Z",
  "page": 1,
  "pageSize": 50
}
```

**响应**：200（全部字段）。排序：在途的在前（按开始时间倒序），其后按结束时间倒序。`usage.source`：`provider` 全部来自服务商回报、`estimate` 全部是估算、`mixed` 两者都有、`none` 没有任何模型调用。

```json
{
  "runs": [
    {
      "id": "job_01J8Z3K9Q4",
      "conversationId": "conv_01J8Z3K9Q0",
      "rootJobId": "job_01J8Z3K9Q4",
      "jobId": "job_01J8Z3K9Q4",
      "parentRunId": null,
      "traceId": "req_01J8Z3K9T1",
      "status": "failed",
      "endErrorCode": "parse",
      "cancelSource": null,
      "guardGate": null,
      "source": "cli",
      "preset": "coding",
      "workdirType": "repo",
      "modelId": "localhost:qwen3.5-9b",
      "serviceVersion": "e7cab935",
      "submittedAt": "2026-12-18T14:02:11.000Z",
      "startedAt": "2026-12-18T14:02:11.402Z",
      "firstChunkAt": "2026-12-18T14:02:13.910Z",
      "endedAt": "2026-12-18T14:03:40.118Z",
      "queueWaitMs": 402,
      "durationMs": 88716,
      "steps": 12,
      "toolCalls": 9,
      "parseFailures": 3,
      "emptyResponses": 0,
      "usage": {
        "promptTokens": 48210,
        "completionTokens": 3011,
        "cachedTokens": 21000,
        "estPromptTokens": 50988,
        "estCompletionTokens": 2870,
        "source": "provider"
      },
      "childRuns": 1,
      "incomplete": false
    },
    {
      "id": "run_01J8Z3K9R7",
      "conversationId": "conv_01J8Z3K9Q0",
      "rootJobId": "job_01J8Z3K9Q4",
      "jobId": null,
      "parentRunId": "job_01J8Z3K9Q4",
      "traceId": "req_01J8Z3K9T1",
      "status": "completed",
      "endErrorCode": null,
      "cancelSource": null,
      "guardGate": null,
      "source": "cli",
      "preset": "coding",
      "workdirType": "repo",
      "modelId": "localhost:qwen3.5-9b",
      "serviceVersion": "e7cab935",
      "submittedAt": null,
      "startedAt": "2026-12-18T14:02:50.000Z",
      "firstChunkAt": "2026-12-18T14:02:51.310Z",
      "endedAt": "2026-12-18T14:03:02.000Z",
      "queueWaitMs": null,
      "durationMs": 12000,
      "steps": 4,
      "toolCalls": 4,
      "parseFailures": 0,
      "emptyResponses": 0,
      "usage": {
        "promptTokens": 9100,
        "completionTokens": 640,
        "cachedTokens": 0,
        "estPromptTokens": 9800,
        "estCompletionTokens": 590,
        "source": "provider"
      },
      "childRuns": 0,
      "incomplete": false
    }
  ],
  "page": 1,
  "pageSize": 50,
  "total": 2
}
```

**错误**

| 码                | HTTP | 何时       | 调用方该怎么办                  |
| ----------------- | ---- | ---------- | ------------------------------- |
| Unauthorized      | 401  | 未登录     | 先登录（cookie 会话）           |
| Validation failed | 400  | 参数不合法 | 按返回的 `details` 修正，不重试 |

```json
{
  "statusCode": 401,
  "message": "Authentication required",
  "error": "Unauthorized",
  "redirect": "/login"
}
```

```json
{ "error": "Validation failed", "details": "pageSize must be <= 100" }
```

### 1.2 GET /api/observability/runs/\:runId

- **用途**：一条运行的完整记录——步、模型调用、工具调用、压缩、子运行
- **鉴权**：登录且为会话本人；不是本人的与不存在回同一个 404
- **幂等**：是
- **模式**：同步
- **调用方**：外部 agent、负责人、langvis 自省工具

**请求**：路径参数 `runId`；无查询参数。作业运行的 `runId` 就是作业 id（`job_…`），子运行是 `run_…`。

**响应**：200（全部字段）。`steps[].rawText` 只在该步解析失败或空响应时非空，其余为 `null`。`toolCalls[].answeredBy` 只有向用户提问 / 审批的调用才有值。`children[]` 是直接子运行的摘要，字段同 1.1 的单条。示例只展示部分行——字段全量，行数以实际为准。

```json
{
  "run": {
    "id": "job_01J8Z3K9Q4",
    "conversationId": "conv_01J8Z3K9Q0",
    "rootJobId": "job_01J8Z3K9Q4",
    "jobId": "job_01J8Z3K9Q4",
    "parentRunId": null,
    "traceId": "req_01J8Z3K9T1",
    "status": "failed",
    "endErrorCode": "parse",
    "cancelSource": null,
    "guardGate": null,
    "source": "cli",
    "preset": "coding",
    "workdirType": "repo",
    "modelId": "localhost:qwen3.5-9b",
    "serviceVersion": "e7cab935",
    "submittedAt": "2026-12-18T14:02:11.000Z",
    "startedAt": "2026-12-18T14:02:11.402Z",
    "firstChunkAt": "2026-12-18T14:02:13.910Z",
    "endedAt": "2026-12-18T14:03:40.118Z",
    "queueWaitMs": 402,
    "loadMs": 180,
    "durationMs": 88716,
    "steps": 12,
    "toolCalls": 9,
    "parseFailures": 3,
    "emptyResponses": 0,
    "usage": {
      "promptTokens": 48210,
      "completionTokens": 3011,
      "cachedTokens": 21000,
      "estPromptTokens": 50988,
      "estCompletionTokens": 2870,
      "source": "provider"
    },
    "childRuns": 1,
    "incomplete": false,
    "params": {
      "model": {
        "modelId": "localhost:qwen3.5-9b",
        "temperature": 0.7,
        "topP": 0.7
      },
      "context": { "threshold": null, "toolOutputCap": null, "modelId": null },
      "guard": {
        "maxIterations": 1000,
        "maxTokenUsage": 1000000,
        "stuckThreshold": 5
      },
      "approval": { "mode": "default" },
      "tools": { "preset": "coding" }
    },
    "budget": {
      "windowTokens": 8192,
      "thresholdTokens": 4536,
      "toolOutputCapTokens": 327
    }
  },
  "steps": [
    {
      "runId": "job_01J8Z3K9Q4",
      "seq": 1,
      "startedAt": "2026-12-18T14:02:11.590Z",
      "totalMs": 2410,
      "projectMs": 4,
      "chatTtftMs": 1980,
      "chatStreamMs": 310,
      "parseMs": 1,
      "guardMs": 0,
      "toolsMs": 0,
      "persistMs": 95,
      "pushMs": 20,
      "otherMs": 0,
      "viewTokens": 2210,
      "viewWindowTokens": 8192,
      "stepsSinceCompaction": 0,
      "emptyResponse": false,
      "parseFailed": false,
      "parseError": null,
      "rawText": null,
      "guardDecision": "pass",
      "guardGate": null,
      "slowQueries": []
    },
    {
      "runId": "job_01J8Z3K9Q4",
      "seq": 7,
      "startedAt": "2026-12-18T14:02:40.000Z",
      "totalMs": 6030,
      "projectMs": 12,
      "chatTtftMs": 2210,
      "chatStreamMs": 3660,
      "parseMs": 2,
      "guardMs": 0,
      "toolsMs": 0,
      "persistMs": 146,
      "pushMs": 0,
      "otherMs": 0,
      "viewTokens": 6104,
      "viewWindowTokens": 8192,
      "stepsSinceCompaction": 5,
      "emptyResponse": false,
      "parseFailed": true,
      "parseError": "Missing or invalid top-level <tool> in <tool_call>",
      "rawText": "<tool_call>\n<tool>read_file</tool>\n<input>{\"path\": \"src/a.ts\"</input>\n</tool_call>",
      "guardDecision": "pass",
      "guardGate": null,
      "slowQueries": [
        {
          "ms": 212,
          "sql": "SELECT ? FROM conversation_events WHERE ? = ? ORDER BY ? ASC"
        }
      ]
    }
  ],
  "modelCalls": [
    {
      "id": "mc_01J8Z3K9S1",
      "runId": "job_01J8Z3K9Q4",
      "stepSeq": 1,
      "conversationId": "conv_01J8Z3K9Q0",
      "traceId": "req_01J8Z3K9T1",
      "toolCallId": null,
      "kind": "chat",
      "providerId": "localhost",
      "modelId": "localhost:qwen3.5-9b",
      "responseId": "chatcmpl-7f1a",
      "finishReason": "stop",
      "attempts": 2,
      "promptTokens": 2214,
      "completionTokens": 88,
      "cachedTokens": 1024,
      "estPromptTokens": 2400,
      "estCompletionTokens": 80,
      "usageSource": "provider",
      "ttftMs": 1980,
      "durationMs": 2290,
      "status": "ok",
      "errorCode": null,
      "units": null,
      "createdAt": "2026-12-18T14:02:13.880Z"
    },
    {
      "id": "mc_01J8Z3K9S2",
      "runId": "job_01J8Z3K9Q4",
      "stepSeq": 3,
      "conversationId": "conv_01J8Z3K9Q0",
      "traceId": "req_01J8Z3K9T1",
      "toolCallId": "tc_01J8Z3K9P1",
      "kind": "embedding",
      "providerId": "localhost",
      "modelId": "localhost:bge-m3",
      "responseId": null,
      "finishReason": null,
      "attempts": 1,
      "promptTokens": null,
      "completionTokens": null,
      "cachedTokens": null,
      "estPromptTokens": 5120,
      "estCompletionTokens": 0,
      "usageSource": "estimate",
      "ttftMs": null,
      "durationMs": 640,
      "status": "ok",
      "errorCode": null,
      "units": { "texts": 5 },
      "createdAt": "2026-12-18T14:02:30.000Z"
    }
  ],
  "toolCalls": [
    {
      "id": "tc_01J8Z3K9P1",
      "runId": "job_01J8Z3K9Q4",
      "stepSeq": 3,
      "name": "document_store",
      "args": { "path": "docs/specs/jobs/spec.md" },
      "status": "completed",
      "failureCategory": null,
      "errorCode": null,
      "error": null,
      "digest": { "documentId": "doc_01J8Z3K9D1", "chunks": 5 },
      "durationMs": 702,
      "offloaded": false,
      "answeredBy": null,
      "startedAt": "2026-12-18T14:02:29.990Z"
    },
    {
      "id": "tc_01J8Z3K9P2",
      "runId": "job_01J8Z3K9Q4",
      "stepSeq": 5,
      "name": "bash",
      "args": {
        "command": "pnpm exec vitest run tests/server",
        "timeout": 120
      },
      "status": "failed",
      "failureCategory": "execution",
      "errorCode": "internal",
      "error": "Error executing tool \"bash\": exit code 1",
      "digest": {
        "cmd": "pnpm exec vitest run tests/server",
        "exitCode": 1,
        "failed": true
      },
      "durationMs": 4180,
      "offloaded": false,
      "answeredBy": null,
      "startedAt": "2026-12-18T14:02:36.000Z"
    },
    {
      "id": "tc_01J8Z3K9P3",
      "runId": "job_01J8Z3K9Q4",
      "stepSeq": 6,
      "name": "ask_user",
      "args": {
        "message": "要删掉旧迁移吗？",
        "formSchema": {
          "type": "object",
          "properties": {
            "choice": { "type": "string", "enum": ["yes", "no"] }
          }
        }
      },
      "status": "completed",
      "failureCategory": null,
      "errorCode": null,
      "error": null,
      "digest": null,
      "durationMs": 48000,
      "offloaded": false,
      "answeredBy": "3f6c1b2e-7a1d-4a3e-9a2b-0c5d1e2f3a4b",
      "startedAt": "2026-12-18T14:02:44.000Z"
    }
  ],
  "compactions": [
    {
      "id": "cmp_01J8Z3K9C1",
      "runId": "job_01J8Z3K9Q4",
      "stepSeq": 9,
      "scope": "history",
      "cutSeq": 412,
      "beforeTokens": 7021,
      "afterTokens": 3110,
      "archivePath": "/home/everseen/repos/langvis/.langvis/offload/conv_01J8Z3K9Q0/archive-412.md",
      "modelCallId": "mc_01J8Z3K9S9",
      "durationMs": 4100,
      "createdAt": "2026-12-18T14:03:01.000Z"
    }
  ],
  "children": [
    {
      "id": "run_01J8Z3K9R7",
      "conversationId": "conv_01J8Z3K9Q0",
      "rootJobId": "job_01J8Z3K9Q4",
      "jobId": null,
      "parentRunId": "job_01J8Z3K9Q4",
      "traceId": "req_01J8Z3K9T1",
      "status": "completed",
      "endErrorCode": null,
      "cancelSource": null,
      "guardGate": null,
      "source": "cli",
      "preset": "coding",
      "workdirType": "repo",
      "modelId": "localhost:qwen3.5-9b",
      "serviceVersion": "e7cab935",
      "submittedAt": null,
      "startedAt": "2026-12-18T14:02:50.000Z",
      "firstChunkAt": "2026-12-18T14:02:51.310Z",
      "endedAt": "2026-12-18T14:03:02.000Z",
      "queueWaitMs": null,
      "durationMs": 12000,
      "steps": 4,
      "toolCalls": 4,
      "parseFailures": 0,
      "emptyResponses": 0,
      "usage": {
        "promptTokens": 9100,
        "completionTokens": 640,
        "cachedTokens": 0,
        "estPromptTokens": 9800,
        "estCompletionTokens": 590,
        "source": "provider"
      },
      "childRuns": 0,
      "incomplete": false
    }
  ]
}
```

**错误**：401 / 400 的 body 同 1.1。

| 码        | HTTP | 何时                   | 调用方该怎么办  |
| --------- | ---- | ---------------------- | --------------- |
| Not found | 404  | 运行不存在或不是本人的 | 核对 id，不重试 |

```json
{ "statusCode": 404, "message": "Run not found", "error": "Not Found" }
```

### 1.3 GET /api/observability/traces

- **用途**：按轮次、会话或时间列出追踪标识——每条是一个请求
- **鉴权**：登录用户；只返回本人会话的
- **幂等**：是
- **模式**：同步
- **调用方**：外部 agent、负责人

**请求**：查询参数（全部字段，全部可选；三者都不给时默认最近 24 小时）

| 字段           | 类型            | 必填 | 约束           | 说明                                         |
| -------------- | --------------- | ---- | -------------- | -------------------------------------------- |
| turnId         | string \| null  | 否   | 16 字符        | 该轮全部请求：创建、流连接、重连、重试、取消 |
| conversationId | string \| null  | 否   | 16 字符        |                                              |
| traceId        | string \| null  | 否   | ≤ 64 字符      | 精确匹配一条                                 |
| from           | string \| null  | 否   | ISO8601        | 开始时间下限（含），默认 24 小时前           |
| to             | string \| null  | 否   | ISO8601        | 开始时间上限（不含），默认现在               |
| page           | integer \| null | 否   | ≥ 1，默认 1    |                                              |
| pageSize       | integer \| null | 否   | 1–100，默认 50 |                                              |

```json
{
  "turnId": "evt_01J8Z3K9E1",
  "conversationId": null,
  "traceId": null,
  "from": null,
  "to": null,
  "page": 1,
  "pageSize": 50
}
```

**响应**：200（全部字段）。只含有作业或轮次归属的请求；`mode` 为 `sse` 的是流连接，`durationMs` 是连接存活时长。排序按开始时间倒序。

```json
{
  "traces": [
    {
      "traceId": "req_01J8Z3K9T1",
      "method": "POST",
      "path": "/api/chat/start/conv_01J8Z3K9Q0",
      "route": "POST /api/chat/start/:conversationId",
      "mode": "http",
      "statusCode": 200,
      "startedAt": "2026-12-18T14:02:11.010Z",
      "durationMs": 392,
      "conversationId": "conv_01J8Z3K9Q0",
      "turnId": "evt_01J8Z3K9E1",
      "jobId": "job_01J8Z3K9Q4",
      "rootJobId": "job_01J8Z3K9Q4",
      "runs": 2,
      "error": null
    },
    {
      "traceId": "req_01J8Z3K9T2",
      "method": "GET",
      "path": "/api/chat/activate/conv_01J8Z3K9Q0?sinceJob=job_01J8Z3K9Q4&sinceSeq=0",
      "route": "GET /api/chat/activate/:conversationId",
      "mode": "sse",
      "statusCode": 200,
      "startedAt": "2026-12-18T14:02:11.300Z",
      "durationMs": 89020,
      "conversationId": "conv_01J8Z3K9Q0",
      "turnId": "evt_01J8Z3K9E1",
      "jobId": "job_01J8Z3K9Q4",
      "rootJobId": "job_01J8Z3K9Q4",
      "runs": 0,
      "error": null
    }
  ],
  "page": 1,
  "pageSize": 50,
  "total": 2
}
```

**错误**：401 / 400 的 body 同 1.1。

### 1.4 GET /api/observability/traces/\:traceId

- **用途**：一条链路——请求、它创建的作业、作业拉起的运行及其时间线与每步环节
- **鉴权**：登录且为会话本人；无会话归属的链路（不该存在）回 404
- **幂等**：是
- **模式**：同步
- **调用方**：外部 agent、负责人

**请求**：路径参数 `traceId`；无查询参数。

**响应**：200（全部字段）。`job` 是该请求创建或操作的作业；`runs[]` 是作业拉起的运行（子运行各一条），`stepList[]` 的字段同 1.2 的 `steps[]`（示例只展示部分行），`modelCalls` 与 `toolCalls` 不在此展开——按 1.2 取。

```json
{
  "trace": {
    "traceId": "req_01J8Z3K9T1",
    "userId": "3f6c1b2e-7a1d-4a3e-9a2b-0c5d1e2f3a4b",
    "method": "POST",
    "path": "/api/chat/start/conv_01J8Z3K9Q0",
    "route": "POST /api/chat/start/:conversationId",
    "mode": "http",
    "statusCode": 200,
    "startedAt": "2026-12-18T14:02:11.010Z",
    "durationMs": 392,
    "conversationId": "conv_01J8Z3K9Q0",
    "turnId": "evt_01J8Z3K9E1",
    "jobId": "job_01J8Z3K9Q4",
    "rootJobId": "job_01J8Z3K9Q4",
    "userAgent": "langvis-cli/0.4.1",
    "error": null
  },
  "job": {
    "id": "job_01J8Z3K9Q4",
    "turnId": "evt_01J8Z3K9E1",
    "attempt": 1,
    "status": "failed",
    "reason": null,
    "errorCode": "parse",
    "createdAt": "2026-12-18T14:02:11.000Z",
    "startedAt": "2026-12-18T14:02:11.402Z",
    "finishedAt": "2026-12-18T14:03:40.200Z",
    "ttftMs": 2508
  },
  "runs": [
    {
      "id": "job_01J8Z3K9Q4",
      "conversationId": "conv_01J8Z3K9Q0",
      "rootJobId": "job_01J8Z3K9Q4",
      "jobId": "job_01J8Z3K9Q4",
      "parentRunId": null,
      "traceId": "req_01J8Z3K9T1",
      "status": "failed",
      "endErrorCode": "parse",
      "cancelSource": null,
      "guardGate": null,
      "source": "cli",
      "preset": "coding",
      "workdirType": "repo",
      "modelId": "localhost:qwen3.5-9b",
      "serviceVersion": "e7cab935",
      "submittedAt": "2026-12-18T14:02:11.000Z",
      "startedAt": "2026-12-18T14:02:11.402Z",
      "firstChunkAt": "2026-12-18T14:02:13.910Z",
      "endedAt": "2026-12-18T14:03:40.118Z",
      "queueWaitMs": 402,
      "loadMs": 180,
      "durationMs": 88716,
      "steps": 12,
      "toolCalls": 9,
      "parseFailures": 3,
      "emptyResponses": 0,
      "usage": {
        "promptTokens": 48210,
        "completionTokens": 3011,
        "cachedTokens": 21000,
        "estPromptTokens": 50988,
        "estCompletionTokens": 2870,
        "source": "provider"
      },
      "childRuns": 1,
      "incomplete": false,
      "stepList": [
        {
          "runId": "job_01J8Z3K9Q4",
          "seq": 1,
          "startedAt": "2026-12-18T14:02:11.590Z",
          "totalMs": 2410,
          "projectMs": 4,
          "chatTtftMs": 1980,
          "chatStreamMs": 310,
          "parseMs": 1,
          "guardMs": 0,
          "toolsMs": 0,
          "persistMs": 95,
          "pushMs": 20,
          "otherMs": 0,
          "viewTokens": 2210,
          "viewWindowTokens": 8192,
          "stepsSinceCompaction": 0,
          "emptyResponse": false,
          "parseFailed": false,
          "parseError": null,
          "rawText": null,
          "guardDecision": "pass",
          "guardGate": null,
          "slowQueries": []
        }
      ]
    },
    {
      "id": "run_01J8Z3K9R7",
      "conversationId": "conv_01J8Z3K9Q0",
      "rootJobId": "job_01J8Z3K9Q4",
      "jobId": null,
      "parentRunId": "job_01J8Z3K9Q4",
      "traceId": "req_01J8Z3K9T1",
      "status": "completed",
      "endErrorCode": null,
      "cancelSource": null,
      "guardGate": null,
      "source": "cli",
      "preset": "coding",
      "workdirType": "repo",
      "modelId": "localhost:qwen3.5-9b",
      "serviceVersion": "e7cab935",
      "submittedAt": null,
      "startedAt": "2026-12-18T14:02:50.000Z",
      "firstChunkAt": "2026-12-18T14:02:51.310Z",
      "endedAt": "2026-12-18T14:02:52.310Z",
      "queueWaitMs": null,
      "loadMs": null,
      "durationMs": 2310,
      "steps": 1,
      "toolCalls": 0,
      "parseFailures": 0,
      "emptyResponses": 0,
      "usage": {
        "promptTokens": 2260,
        "completionTokens": 160,
        "cachedTokens": 0,
        "estPromptTokens": 2450,
        "estCompletionTokens": 150,
        "source": "provider"
      },
      "childRuns": 0,
      "incomplete": false,
      "stepList": [
        {
          "runId": "run_01J8Z3K9R7",
          "seq": 1,
          "startedAt": "2026-12-18T14:02:50.100Z",
          "totalMs": 2200,
          "projectMs": 3,
          "chatTtftMs": 1210,
          "chatStreamMs": 900,
          "parseMs": 1,
          "guardMs": 0,
          "toolsMs": 0,
          "persistMs": 86,
          "pushMs": 0,
          "otherMs": 0,
          "viewTokens": 2100,
          "viewWindowTokens": 8192,
          "stepsSinceCompaction": 0,
          "emptyResponse": false,
          "parseFailed": false,
          "parseError": null,
          "rawText": null,
          "guardDecision": "pass",
          "guardGate": null,
          "slowQueries": []
        }
      ]
    }
  ]
}
```

**错误**：401 / 400 的 body 同 1.1。

| 码        | HTTP | 何时                   | 调用方该怎么办             |
| --------- | ---- | ---------------------- | -------------------------- |
| Not found | 404  | 链路不存在或不是本人的 | 用 1.3 按轮次找，不盲猜 id |

```json
{ "statusCode": 404, "message": "Trace not found", "error": "Not Found" }
```

### 1.5 GET /api/observability/logs

- **用途**：按追踪标识取该次请求的日志条目——链路定位到节点之后看它当时在干什么
- **鉴权**：登录用户；只返回本人会话的条目（无会话归属的条目不返回）
- **幂等**：是
- **模式**：同步
- **调用方**：外部 agent、负责人

**请求**：查询参数

| 字段    | 类型            | 必填 | 约束                                | 说明                            |
| ------- | --------------- | ---- | ----------------------------------- | ------------------------------- |
| traceId | string          | 是   | ≤ 64 字符                           | 追踪标识                        |
| runId   | string \| null  | 否   | 16 字符                             | 只取该运行的条目                |
| from    | string \| null  | 否   | ISO8601，默认 24 小时前             | 时间窗下限（含）；窗口最长 7 天 |
| to      | string \| null  | 否   | ISO8601，默认现在                   | 时间窗上限（不含）              |
| level   | enum \| null    | 否   | `error` / `warn` / `info` / `debug` | 最低级别；缺省全部              |
| limit   | integer \| null | 否   | 1–1000，默认 200                    | 单次上限                        |
| order   | enum \| null    | 否   | `asc` / `desc`，默认 `asc`          |                                 |

```json
{
  "traceId": "req_01J8Z3K9T1",
  "runId": "job_01J8Z3K9Q4",
  "from": null,
  "to": null,
  "level": null,
  "limit": 200,
  "order": "asc"
}
```

**响应**：200（全部字段）。`truncated` 为真表示命中条目超过 `limit`（或扫描超出文件数上限）——收窄时间窗再查。`meta` 是日志行的其余字段原样。`source`：失败日志是它所在的层（见下），其余日志是模块名。

```json
{
  "entries": [
    {
      "timestamp": "2026-12-18T14:02:11.020Z",
      "level": "info",
      "source": null,
      "message": "-> POST /api/chat/start/conv_01J8Z3K9Q0",
      "traceId": "req_01J8Z3K9T1",
      "runId": null,
      "conversationId": "conv_01J8Z3K9Q0",
      "meta": {
        "type": "->",
        "method": "POST",
        "url": "/api/chat/start/conv_01J8Z3K9Q0",
        "ip": "127.0.0.1",
        "headers": {
          "user-agent": "langvis-cli/0.4.1",
          "content-type": "application/json",
          "accept": "application/json",
          "x-request-id": "req_01J8Z3K9T1"
        }
      }
    },
    {
      "timestamp": "2026-12-18T14:02:40.014Z",
      "level": "warn",
      "source": "parse",
      "message": "Parse failed: Invalid response: missing or invalid top-level `tool`",
      "traceId": "req_01J8Z3K9T1",
      "runId": "job_01J8Z3K9Q4",
      "conversationId": "conv_01J8Z3K9Q0",
      "meta": {
        "scope": "parse",
        "rawTextChars": 1832,
        "error": {
          "name": "Error",
          "message": "Invalid response: missing or invalid top-level `tool`",
          "code": null,
          "status": null,
          "details": null,
          "stack": null,
          "cause": null
        }
      }
    },
    {
      "timestamp": "2026-12-18T14:02:41.377Z",
      "level": "error",
      "source": "tool",
      "message": "Tool call failed: File not found: notes/missing.md",
      "traceId": "req_01J8Z3K9T1",
      "runId": "job_01J8Z3K9Q4",
      "conversationId": "conv_01J8Z3K9Q0",
      "meta": {
        "scope": "tool",
        "callId": "tc_01J8Z3K9Q7",
        "tool": "read_file",
        "code": "internal",
        "category": "execution",
        "durationMs": 2,
        "error": {
          "name": "Error",
          "message": "File not found: notes/missing.md",
          "code": null,
          "status": null,
          "details": null,
          "stack": "Error: File not found: notes/missing.md\n    at ReadFileTool.call (…/ReadFile/index.ts:31:13)\n    … (+3 more)",
          "cause": null
        }
      }
    }
  ],
  "scannedFiles": 3,
  "truncated": false
}
```

**失败日志的形状**：每个失败节点都有一条（spec §5.5「不漏」），`meta.scope` 标出层——`run` / `tool` / `parse` / `model` / `job` / `http` / `record` / `system`；`meta.error` 是归一化后的错误（`stack` 截到 20 行，没有堆栈为 `null`；服务商的错误体在 `details`，HTTP 状态在 `status`）。工具失败的条目带 `callId`，与 1.2 的 `toolCalls[].id` 对得上；`meta.backfill: true` 表示是记录器兜底补的，不是失败现场记的。级别：执行失败、超时、运行失败是 `error`；参数不合法、被拒、取消、解析失败、看门狗收回是 `warn`。

**错误**

| 码                | HTTP | 何时                       | 调用方该怎么办            |
| ----------------- | ---- | -------------------------- | ------------------------- |
| Unauthorized      | 401  | 未登录                     | 先登录                    |
| Validation failed | 400  | 缺 `traceId` 或窗口超 7 天 | 补参数 / 收窄窗口，不重试 |

```json
{ "error": "Validation failed", "details": "time window must be <= 7 days" }
```

### 1.6 GET /api/observability/stats

- **用途**：分组聚合——环节分位、工具失败率、解析失败率、代答率、用量、排队等待、结束原因
- **鉴权**：登录用户；只聚合本人会话的数据（运行之外且无会话归属的模型调用计入用量）
- **幂等**：是
- **模式**：同步
- **调用方**：外部 agent、负责人、langvis 自省工具

**请求**：查询参数。`metric` 决定输出的指标列；`groupBy` 决定分组列（可多选，逗号分隔）；其余为过滤。分组超过 500 个时返回 400——加过滤或减少分组维度。

| 字段           | 类型           | 必填 | 约束                                                                                                                                                                                      | 说明                                           |
| -------------- | -------------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| metric         | enum           | 是   | `stepPhases` / `toolFailures` / `parseFailures` / `guardAnswers` / `usage` / `queueWait` / `outcomes`                                                                                     |                                                |
| from           | string \| null | 否   | ISO8601，默认 7 天前                                                                                                                                                                      | 按结束时间（`usage` 按调用时间）               |
| to             | string \| null | 否   | ISO8601，默认现在                                                                                                                                                                         |                                                |
| groupBy        | string \| null | 否   | 逗号分隔，取自 `day` / `model` / `preset` / `source` / `workdirType` / `version` / `conversationId` / `rootJobId` / `tool` / `failureCategory` / `gate` / `kind` / `status` / `errorCode` | 每个指标可用的维度见响应；不适用的维度返回 400 |
| modelId        | string \| null | 否   |                                                                                                                                                                                           |                                                |
| preset         | string \| null | 否   |                                                                                                                                                                                           |                                                |
| source         | enum \| null   | 否   | `cli` / `web` / `email`                                                                                                                                                                   |                                                |
| workdirType    | enum \| null   | 否   | `repo` / `archive` / `temp` / `other`                                                                                                                                                     |                                                |
| serviceVersion | string \| null | 否   |                                                                                                                                                                                           |                                                |
| conversationId | string \| null | 否   | 16 字符                                                                                                                                                                                   |                                                |
| rootJobId      | string \| null | 否   | 16 字符                                                                                                                                                                                   |                                                |

各指标允许的 `groupBy` 维度：`stepPhases`、`parseFailures`、`queueWait`、`outcomes` 可用 `day` / `model` / `preset` / `source` / `workdirType` / `version` / `conversationId` / `rootJobId`（`parseFailures` 另有内含的「是否压缩后」列，不作为分组维度）；`toolFailures` 另加 `tool` / `failureCategory`；`guardAnswers` 另加 `gate`；`outcomes` 另加 `status` / `errorCode`；`usage` 可用 `day` / `model` / `preset` / `source` / `workdirType` / `version` / `conversationId` / `kind`。

```json
{
  "metric": "stepPhases",
  "from": null,
  "to": null,
  "groupBy": "model,day",
  "modelId": null,
  "preset": null,
  "source": null,
  "workdirType": null,
  "serviceVersion": null,
  "conversationId": null,
  "rootJobId": null
}
```

**响应**：200（全部字段）。分组列在前（名字同 `groupBy`），指标列在后。`p50` / `p95` 是毫秒；比例是 0–1 的小数。下面按七个指标各给一个完整响应。

`metric=stepPhases`：

```json
{
  "metric": "stepPhases",
  "from": "2026-12-12T00:00:00.000Z",
  "to": "2026-12-19T00:00:00.000Z",
  "groupBy": ["model", "day"],
  "rows": [
    {
      "model": "localhost:qwen3.5-9b",
      "day": "2026-12-18T00:00:00.000Z",
      "steps": 412,
      "total": { "p50": 3120, "p95": 9800 },
      "project": { "p50": 4, "p95": 14 },
      "chatTtft": { "p50": 1900, "p95": 4100 },
      "chatStream": { "p50": 880, "p95": 5200 },
      "parse": { "p50": 1, "p95": 3 },
      "guard": { "p50": 0, "p95": 1 },
      "tools": { "p50": 0, "p95": 6100 },
      "persist": { "p50": 92, "p95": 260 },
      "push": { "p50": 18, "p95": 60 },
      "other": { "p50": 2, "p95": 40 }
    }
  ]
}
```

`metric=toolFailures`（`groupBy=tool`）：

```json
{
  "metric": "toolFailures",
  "from": "2026-12-12T00:00:00.000Z",
  "to": "2026-12-19T00:00:00.000Z",
  "groupBy": ["tool"],
  "rows": [
    {
      "tool": "bash",
      "calls": 310,
      "failures": 48,
      "failure_rate": 0.155,
      "invalidInput": 21,
      "execution": 20,
      "timeout": 5,
      "denied": 2,
      "cancelled": 0
    },
    {
      "tool": "document_store",
      "calls": 40,
      "failures": 0,
      "failure_rate": 0,
      "invalidInput": 0,
      "execution": 0,
      "timeout": 0,
      "denied": 0,
      "cancelled": 0
    }
  ]
}
```

`metric=parseFailures`（`groupBy=model,preset`）：

```json
{
  "metric": "parseFailures",
  "from": "2026-12-12T00:00:00.000Z",
  "to": "2026-12-19T00:00:00.000Z",
  "groupBy": ["model", "preset"],
  "rows": [
    {
      "model": "localhost:qwen3.5-9b",
      "preset": "coding",
      "steps": 412,
      "parse_failures": 27,
      "parse_failure_rate": 0.066,
      "empty_responses": 2,
      "post_compaction_steps": 96,
      "post_compaction_failures": 11,
      "post_compaction_parse_failure_rate": 0.115
    }
  ]
}
```

`metric=guardAnswers`（`groupBy=gate`）：

```json
{
  "metric": "guardAnswers",
  "from": "2026-12-12T00:00:00.000Z",
  "to": "2026-12-19T00:00:00.000Z",
  "groupBy": ["gate"],
  "rows": [
    { "gate": "budget", "runs": 2, "guard_answers": 2, "guard_answer_rate": 1 },
    { "gate": "stuck", "runs": 5, "guard_answers": 5, "guard_answer_rate": 1 },
    {
      "gate": "iterations",
      "runs": 0,
      "guard_answers": 0,
      "guard_answer_rate": 0
    }
  ]
}
```

`metric=usage`（`groupBy=day,model,kind`）：

```json
{
  "metric": "usage",
  "from": "2026-12-12T00:00:00.000Z",
  "to": "2026-12-19T00:00:00.000Z",
  "groupBy": ["day", "model", "kind"],
  "rows": [
    {
      "day": "2026-12-18T00:00:00.000Z",
      "model": "localhost:qwen3.5-9b",
      "kind": "chat",
      "calls": 396,
      "promptTokens": 48210,
      "completionTokens": 3011,
      "cachedTokens": 21000,
      "estPromptTokens": 50988,
      "estCompletionTokens": 2870,
      "providerCalls": 380,
      "estimateCalls": 16
    },
    {
      "day": "2026-12-18T00:00:00.000Z",
      "model": "localhost:qwen3.5-9b",
      "kind": "compaction",
      "calls": 3,
      "promptTokens": 21000,
      "completionTokens": 1400,
      "cachedTokens": 18000,
      "estPromptTokens": 22500,
      "estCompletionTokens": 1300,
      "providerCalls": 3,
      "estimateCalls": 0
    },
    {
      "day": "2026-12-18T00:00:00.000Z",
      "model": "localhost:bge-m3",
      "kind": "embedding",
      "calls": 12,
      "promptTokens": null,
      "completionTokens": null,
      "cachedTokens": null,
      "estPromptTokens": 61440,
      "estCompletionTokens": 0,
      "providerCalls": 0,
      "estimateCalls": 12
    }
  ]
}
```

`metric=queueWait`（`groupBy=day`）：

```json
{
  "metric": "queueWait",
  "from": "2026-12-12T00:00:00.000Z",
  "to": "2026-12-19T00:00:00.000Z",
  "groupBy": ["day"],
  "rows": [
    {
      "day": "2026-12-18T00:00:00.000Z",
      "runs": 58,
      "p50": 380,
      "p95": 1200,
      "max": 2400
    }
  ]
}
```

`metric=outcomes`（`groupBy=status`）：

```json
{
  "metric": "outcomes",
  "from": "2026-12-12T00:00:00.000Z",
  "to": "2026-12-19T00:00:00.000Z",
  "groupBy": ["status"],
  "rows": [
    {
      "status": "completed",
      "runs": 40,
      "share": 0.69,
      "avgSteps": 9.4,
      "avgDurationMs": 41200,
      "avgPromptTokens": 31200,
      "avgCompletionTokens": 1900
    },
    {
      "status": "guard_answered",
      "runs": 7,
      "share": 0.12,
      "avgSteps": 44.1,
      "avgDurationMs": 201000,
      "avgPromptTokens": 402100,
      "avgCompletionTokens": 8200
    },
    {
      "status": "cancelled",
      "runs": 3,
      "share": 0.05,
      "avgSteps": 5.0,
      "avgDurationMs": 18800,
      "avgPromptTokens": 9800,
      "avgCompletionTokens": 600
    },
    {
      "status": "failed",
      "runs": 6,
      "share": 0.1,
      "avgSteps": 11.2,
      "avgDurationMs": 66000,
      "avgPromptTokens": 51200,
      "avgCompletionTokens": 2400
    },
    {
      "status": "interrupted",
      "runs": 2,
      "share": 0.03,
      "avgSteps": 3.5,
      "avgDurationMs": 22000,
      "avgPromptTokens": 7100,
      "avgCompletionTokens": 400
    }
  ]
}
```

**错误**：401 的 body 同 1.1。

| 码                | HTTP | 何时                                  | 调用方该怎么办                  |
| ----------------- | ---- | ------------------------------------- | ------------------------------- |
| Validation failed | 400  | 未知 `metric`、维度不适用、分组超 500 | 按返回的 `details` 修正，不重试 |

```json
{
  "error": "Validation failed",
  "details": "groupBy tool is not available for metric queueWait"
}
```

### 1.7 GET /api/observability/health

- **用途**：健康快照——每个实例的进程指标、队列深度、近期终态与上游错误、观测自身的状态
- **鉴权**：登录用户
- **幂等**：是
- **模式**：同步
- **调用方**：外部 agent、负责人

**请求**：无查询参数。

**响应**：200（全部字段）。`instances[]` 来自各实例每 10 秒发布到 Redis 的快照，30 秒没刷新的实例不出现。`jobs.terminalSinceStart` 是该实例启动以来的终态计数；`last24h` 的终态、上游错误按码与排队等待来自运行记录，是全实例的合计。顶层 `observability.enabled` 是调用方的全局开关状态——为假时没有新记录产生。`runningOrphans` 是停在运行中超过一小时的记录数，该为 0。内存单位字节。

```json
{
  "observedAt": "2026-12-19T08:00:00.000Z",
  "db": { "ok": true },
  "redis": { "ok": true },
  "last24h": {
    "terminal": {
      "completed": 40,
      "guard_answered": 7,
      "cancelled": 3,
      "failed": 6,
      "interrupted": 2
    },
    "upstreamErrors": {
      "timeout": 4,
      "rate_limited": 2,
      "provider": 1,
      "auth": 0
    },
    "queueWait": { "p50": 380, "p95": 1200 }
  },
  "observability": { "enabled": true },
  "instances": [
    {
      "instanceId": "tss:4211",
      "startedAt": "2026-12-19T06:30:00.000Z",
      "uptimeSec": 5400,
      "memory": {
        "rss": 314572800,
        "heapUsed": 120193888,
        "external": 1048576
      },
      "eventLoop": { "p50Ms": 1.2, "p95Ms": 8.4, "maxMs": 210 },
      "queueDepth": 0,
      "jobs": {
        "terminalSinceStart": {
          "completed": 12,
          "guard_answered": 1,
          "cancelled": 0,
          "failed": 1,
          "interrupted": 0
        },
        "lastReclaimedAt": "2026-12-19T07:12:00.000Z"
      },
      "observability": {
        "recordsLost": 0,
        "flushTimeouts": 0,
        "lastFlushMs": 14,
        "runningOrphans": 0
      },
      "http": [
        {
          "route": "POST /api/chat/start/:conversationId",
          "status": 200,
          "count": 31
        },
        {
          "route": "GET /api/chat/activate/:conversationId",
          "status": 200,
          "count": 29
        },
        { "route": "GET /api/observability/runs", "status": 200, "count": 4 }
      ]
    }
  ]
}
```

**错误**：401 的 body 同 1.1。Redis 不可用时 `redis.ok` 为 `false`、`instances` 只含当前实例，不报错。

## 2. 通用约定

- **分页**：`page` / `pageSize`，与项目其他列表一致；`pageSize` 上限 100。
- **时间**：ISO8601 UTC；缺省窗口——`traces` 与 `logs` 24 小时，`stats` 7 天；`logs` 窗口最长 7 天（日志保留 14 天，按小时切文件）。
- **归属**：与现有会话接口一致——不是本人的与不存在回同一个 404；按会话或运行寻址的接口都先校验归属。
- **只读**：没有任何写接口；日后的自省工具直接包这七个接口，不另做数据。
