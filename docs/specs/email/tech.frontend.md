# 邮件收件箱 · 前端方案

> 负责人：EverSeen　更新：2026-12-19
> 所属方案：[tech.md](tech.md)　接口：[tech.api.md](tech.api.md)
>
> 基线写完整的前端设计；变更只写改动涉及的部分，且写变更后的完整内容，未变的章节整节删掉。不复述 spec，引用它的章节号。
> 按功能点组织：一个功能点 = 一个页面或一个交互，对应 spec §4.x，它的组件、状态、接口、UI 状态、交互全在这一节里。跨功能点的东西只在 §1 写一次。

## 1. 全局

**路由表**

| 路由    | 页面 | 功能点 | 谁能访问 | 从哪进入         |
| ------- | ---- | ------ | -------- | ---------------- |
| /emails | 邮件 | §3.1   | 已登录   | 顶部导航"Emails" |

路由由 `src/client/routes/index.ts` 按 `src/client/pages/*/index.tsx` 自动生成（`Emails` → `/emails`），不手工登记。

**组件树**

```text
Emails (src/client/pages/Emails/index.tsx)
├── 搜索表单 (Form: from / subject / status / timeRange)   → §3.1
├── Table (antd, 分页, 列表项操作列: 查看 / 归档 / 删除)     → §3.1
└── 详情 Modal (Descriptions + 正文 html-content)           → §3.1
```

**共享状态**

| 状态     | 类型   | 放哪                                                | 谁用     |
| -------- | ------ | --------------------------------------------------- | -------- |
| 邮件列表 | 服务端 | `emailStore`（`src/client/store/modules/email.ts`） | 邮件页   |
| 当前详情 | 服务端 | `emailStore.currentEmail`                           | 详情弹窗 |

**约定**：接口调用先声明在 store 模块（`@api('/api/emails')`），组件只消费 store；异步状态用 `useAsyncFn`，不手写 loading；分页用 `usePagination` hook，返回 `dataSource` / `pagination` / `loading` / `search` / `reset` / `refresh`；文案一律 `settingStore.tr(...)`（`src/server/locales/*/translation.json`），日期用 dayjs 格式化。

## 2. 决策与取舍

### 决策 1：正文用 `dangerouslySetInnerHTML` 渲染清洗后的 HTML

- **备选**：纯文本渲染；iframe 沙箱。
- **为什么选它**：newsletter 的正文是 HTML，纯文本会丢排版；清洗在服务端入库时已做（`sanitizeHtml`），前端不再二次处理。iframe 对 2k 封量级是多余的复杂度。
- **何时重新考虑**：清洗规则出现漏网（XSS）时改成沙箱 iframe。

## 3. 功能点

### 3.1 邮件页（spec §4.2、§4.3、§4.4）

一句话：浏览、筛选、查看、归档、删除收件箱里的邮件。入口见 §1 路由表。

**组件**：`src/client/pages/Emails/index.tsx`——搜索 `Form`（`from` / `subject` / `status` / `timeRange`）、`Table`、详情 `Modal`、归档与删除的 `Popconfirm`、附件数的 `Tooltip`。

**状态**

| 状态         | 类型   | 放哪                                                | 失效 / 更新时机                              |
| ------------ | ------ | --------------------------------------------------- | -------------------------------------------- |
| 列表与分页   | 服务端 | `usePagination(emailStore)`（默认 10 条）           | 归档 / 删除成功后 `refresh()`；点搜索 / 重置 |
| 筛选条件     | 客户端 | `Form` 实例                                         | 重置清空，回到第一页                         |
| 选中详情     | 服务端 | `selectedEmail` + `detailApi`                       | 点"查看"时拉取，弹窗关闭保留                 |
| 详情弹窗开关 | 客户端 | `detailModalOpen`                                   | 关闭即关                                     |
| 行操作进行中 | 客户端 | `actionLoadingId`（`archive:<id>` / `delete:<id>`） | 请求结束清空                                 |

**接口消费**：契约见 tech.api.md §1

| 接口                              | 触发                     | loading 表现                 | 失败处理                                      | 重试     |
| --------------------------------- | ------------------------ | ---------------------------- | --------------------------------------------- | -------- |
| GET /api/emails（列表项不带正文） | 进入页面、翻页、点搜索   | 表格 loading                 | `usePagination` 统一                          | 手动刷新 |
| GET /api/emails/:id               | 点"查看"                 | 按钮无 loading，拉到才开弹窗 | 无邮件则不开弹窗                              | 再点     |
| POST /api/emails/archive/:id      | 点"归档"（已归档需确认） | 该行归档按钮 loading         | `message.error('Archive failed')`，列表不刷新 | 再点     |
| DELETE /api/emails/:id            | Popconfirm 确认          | 该行删除按钮 loading         | 全局 `message`                                | 再点     |

**数据流**：一条直链——组件调 store 方法 → `@api` 发请求 → 结果写回 store（`items` / `total` / `currentEmail`）→ `observer` 组件重渲染；`usePagination` 把 `search(filters)` 翻成分页参数调 `emailStore.list`。不画图。

**UI 状态**

- **加载中**：表格 loading；行操作的按钮各自 loading（同一时刻只有一行在操作）。
- **空数据**：表格默认空态；筛选无结果与收件箱为空不区分。
- **错误**：接口失败走全局 `message`，列表保持上次数据。
- **无权限**：不存在——登录即可（spec §2）。

**交互**

- 搜索：`from` / `subject` 文本、`status` 下拉（未归档 / 已归档）、`timeRange` 转成 `startDate` / `endDate`（ISO）；重置清空表单并回到第一页。
- 列表项：发件人、主题、状态 Tag（已归档绿 / 未归档默认）、发送与接收时间（`YYYY-MM-DD HH:mm`）、附件（数量 Tag，Tooltip 列文件名；无附件 `-`）、入库时间、操作列（查看 / 归档 / 删除）。
- 查看：拉详情成功后开弹窗；弹窗里 `Descriptions` 列发件人、收件人、主题、发送 / 接收 / 入库时间、Message-ID、附件名 Tag，正文区块渲染 `content`。
- 归档：未归档的直接发；已归档的先 Popconfirm「This email has been archived. Archive again?」。成功后刷新当前页并 `window.open('/?conversationId=<id>', '_blank')` 在新标签打开归档会话——生成在新标签里跑，本页不等待。
- 删除：Popconfirm「Delete this email?」确认后删，成功刷新当前页并提示。

**交互时序**（归档）

```mermaid
sequenceDiagram
    autonumber
    participant U as 用户
    participant Btn as 操作列「归档」按钮
    participant Page as Emails 页面
    participant Store as emailStore
    participant API as 后端

    U->>Btn: 点「归档」
    Btn->>Page: handleArchive(record)
    Page->>Page: actionLoadingId = archive:id
    Page->>Store: archiveEmail({ id })
    Store->>API: POST /api/emails/archive/:id（cookie）
    API-->>Store: { conversationId }
    Store-->>Page: 结果
    Page->>Store: refresh()（状态列变绿）
    Page->>U: 新标签打开 /?conversationId=…
    Page->>Page: actionLoadingId = null
```
