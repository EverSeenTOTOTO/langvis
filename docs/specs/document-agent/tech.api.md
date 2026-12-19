# 文档归档与检索 · 接口契约

> 负责人：EverSeen　更新：2026-12-19
> 所属方案：[tech.md](tech.md)
>
> 这是前后端（及所有调用方）之间的握手：先定契约，两侧再并行开发。基线写完整契约；变更只写新增或变化的接口，写变更后的完整定义。不复述 spec，不写实现。小节标题就是接口清单，不另设摘要。每个接口都有全量字段的出入参示例，不省略。

## 1. 接口定义

### 1.1 GET /api/documents

- **用途**：文档列表，分页 + 筛选
- **鉴权**：登录即可；任意用户看到同一个库
- **幂等**：是
- **模式**：同步
- **调用方**：文档页（tech.frontend.md §2.1）

**请求**：查询参数（全部字段，全部可选）

| 字段      | 类型      | 必填 | 约束                                                                        | 说明                   |
| --------- | --------- | ---- | --------------------------------------------------------------------------- | ---------------------- |
| keyword   | string    | 否   |                                                                             | 匹配标题或关键词，子串 |
| category  | enum      | 否   | `tech_blog` / `social_media` / `paper` / `documentation` / `news` / `other` |                        |
| startTime | date-time | 否   | ISO 8601                                                                    | 入库时间下限           |
| endTime   | date-time | 否   | ISO 8601                                                                    | 入库时间上限           |
| page      | integer   | 否   | ≥ 1，默认 1                                                                 |                        |
| pageSize  | integer   | 否   | 1–100，默认 10                                                              |                        |

```json
{
  "keyword": "重连",
  "category": "tech_blog",
  "startTime": "2026-12-01T00:00:00.000Z",
  "endTime": "2026-12-19T23:59:59.000Z",
  "page": 1,
  "pageSize": 10
}
```

**响应**：200（全部字段；列表项不含 `rawContent` 与 `metadata`）

```json
{
  "items": [
    {
      "id": "3f2a9c1e-7b4d-4e8a-9c2f-1d5b6a7e8f90",
      "title": "SSE 断线重连的几种边界",
      "summary": "按游标续传、流裁剪后重画、刚结束作业补尾巴三种情况的处理",
      "keywords": ["SSE", "重连", "游标"],
      "category": "tech_blog",
      "sourceType": "web",
      "sourceUrl": "https://example.com/posts/sse-reconnect",
      "createdAt": "2026-12-18T08:12:33.000Z",
      "updatedAt": "2026-12-18T08:12:33.000Z"
    }
  ],
  "total": 42,
  "page": 1,
  "pageSize": 10
}
```

**错误**

| 码           | HTTP | 何时                                                       | 调用方该怎么办   |
| ------------ | ---- | ---------------------------------------------------------- | ---------------- |
| Unauthorized | 401  | 未登录                                                     | 跳登录           |
| Bad Request  | 400  | `pageSize` 超出 1–100、`category` 不在枚举内、时间格式错误 | 修正参数，不重试 |

```json
{ "error": "Unauthorized" }
```

```json
{ "statusCode": 400, "message": "<ajv 校验错误文本>", "error": "Bad Request" }
```

### 1.2 GET /api/documents/\:id

- **用途**：文档详情，含原文、分类专属元数据与分块数
- **鉴权**：登录即可
- **幂等**：是
- **模式**：同步
- **调用方**：文档页详情弹窗

**请求**：只有路径参数 `id`（uuid）

**响应**：200（全部字段；`metadata` 按分类只填对应字段，其余为 null）

```json
{
  "id": "3f2a9c1e-7b4d-4e8a-9c2f-1d5b6a7e8f90",
  "title": "SSE 断线重连的几种边界",
  "summary": "按游标续传、流裁剪后重画、刚结束作业补尾巴三种情况的处理",
  "keywords": ["SSE", "重连", "游标"],
  "category": "tech_blog",
  "sourceUrl": "https://example.com/posts/sse-reconnect",
  "sourceType": "web",
  "rawContent": "<完整原文……>",
  "metadata": {
    "platform": "掘金",
    "techStack": ["TypeScript", "Node.js"],
    "author": null,
    "publishedAt": null,
    "authors": null,
    "venue": null,
    "year": null,
    "library": null,
    "version": null,
    "source": null,
    "region": null
  },
  "createdAt": "2026-12-18T08:12:33.000Z",
  "updatedAt": "2026-12-18T08:12:33.000Z",
  "chunkCount": 7
}
```

**错误**

| 码                 | HTTP | 何时           | 调用方该怎么办 |
| ------------------ | ---- | -------------- | -------------- |
| Unauthorized       | 401  | 未登录         | 跳登录         |
| Document not found | 404  | 不存在或已删除 | 提示，刷新列表 |

```json
{ "error": "Unauthorized" }
```

```json
{ "error": "Document not found" }
```

### 1.3 DELETE /api/documents/\:id

- **用途**：删除文档及其全部分块（级联，不可恢复）
- **鉴权**：登录即可
- **幂等**：否——第二次调用 404
- **模式**：同步
- **调用方**：文档页删除确认

**请求**：只有路径参数 `id`

**响应**：200（全部字段）

```json
{ "success": true }
```

**错误**

| 码                 | HTTP | 何时           | 调用方该怎么办       |
| ------------------ | ---- | -------------- | -------------------- |
| Unauthorized       | 401  | 未登录         | 跳登录               |
| Document not found | 404  | 不存在或已删除 | 当作已删除，刷新列表 |

```json
{ "error": "Unauthorized" }
```

```json
{ "error": "Document not found" }
```
