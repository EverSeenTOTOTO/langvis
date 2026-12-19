# 文档归档与检索 · 前端方案

> 负责人：EverSeen　更新：2026-12-19
> 所属方案：[tech.md](tech.md)　接口：[tech.api.md](tech.api.md)
>
> 基线写完整的前端设计；变更只写改动涉及的部分，且写改动后的完整内容，未变的章节整节删掉。不复述 spec，引用它的章节号。
> 按功能点组织：一个功能点 = 一个页面或一个交互，对应 spec §5.x，它的组件、状态、接口、UI 状态、交互全在这一节里。跨功能点的东西只在 §1 写一次。

## 1. 全局

**路由表**

| 路由       | 页面 | 功能点 | 谁能访问 | 从哪进入            |
| ---------- | ---- | ------ | -------- | ------------------- |
| /documents | 文档 | §3.1   | 已登录   | 顶部导航"Documents" |

**组件树**

```text
Documents (src/client/pages/Documents/index.tsx)
├── 搜索表单 (Form: keyword / category / timeRange)   → §3.1
├── Table (antd, 分页)                                  → §3.1
└── 详情 Modal                                          → §3.1
```

**共享状态**

| 状态     | 类型   | 放哪                                                      | 谁用   |
| -------- | ------ | --------------------------------------------------------- | ------ |
| 文档列表 | 服务端 | `documentStore`（`src/client/store/modules/document.ts`） | 文档页 |

**约定**：接口调用先声明在 store 模块（`@api('/api/documents')`），组件只消费 store；异步状态用 `useAsyncFn`，不手写 loading；分页用 `usePagination` hook，返回 `dataSource` / `pagination` / `loading` / `search` / `reset` / `refresh`。

## 3. 功能点

### 3.1 文档页（spec §5.5）

一句话：浏览、筛选、查看、删除文档库。入口见 §1 路由表。

**组件**：`src/client/pages/Documents/index.tsx`——搜索 `Form`、`Table`、详情 `Modal`、删除 `Popconfirm`。

**状态**

| 状态         | 类型   | 放哪                             | 失效 / 更新时机                       |
| ------------ | ------ | -------------------------------- | ------------------------------------- |
| 列表与分页   | 服务端 | `usePagination(documentStore)`   | 删除成功后 `refresh()`；点搜索 / 重置 |
| 筛选条件     | 客户端 | `Form` 实例                      | 重置清空                              |
| 选中详情     | 服务端 | `selectedDocument` + `detailApi` | 点"详情"时拉取，弹窗关闭保留          |
| 删除中       | 客户端 | `deletingId`                     | 请求结束清空                          |
| 详情弹窗开关 | 客户端 | `detailModalOpen`                | 关闭即关                              |

**接口消费**：契约见 tech.api.md §1

| 接口                      | 触发                   | loading 表现                 | 失败处理             | 重试     |
| ------------------------- | ---------------------- | ---------------------------- | -------------------- | -------- |
| GET /api/documents        | 进入页面、翻页、点搜索 | 表格 loading                 | `usePagination` 统一 | 手动刷新 |
| GET /api/documents/:id    | 点"详情"               | 按钮无 loading，拉到才开弹窗 | 无文档则不开弹窗     | 再点     |
| DELETE /api/documents/:id | Popconfirm 确认        | 该行删除按钮 loading         | `message.error`      | 再点     |

**UI 状态**

- **加载中**：表格 loading。
- **空数据**：表格默认空态；筛选无结果与库为空不区分。
- **错误**：接口失败走全局 `message`，列表保持上次数据。
- **无权限**：不存在——登录即可（spec §2）。

**交互**：时间范围选择器转 ISO 字符序后作为 `startTime` / `endTime`；重置清空表单并回到第一页；删除需 Popconfirm 确认，成功后刷新当前页并提示；关键词最多展示 3 个。
