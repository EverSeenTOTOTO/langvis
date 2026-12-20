# 用户与登录 · 前端方案

> 负责人：EverSeen　更新：2026-12-20
> 所属方案：[tech.md](tech.md)　接口：[tech.api.md](tech.api.md)
>
> 基线写完整的前端设计；变更只写改动涉及的部分，且写变更后的完整内容，未变的章节整节删掉。不复述 spec，引用它的章节号。
> 按功能点组织：一个功能点 = 一个页面或一个交互，对应 spec §4.x，它的组件、状态、接口、UI 状态、交互全在这一节里。跨功能点的东西只在 §1 写一次。

## 1. 全局

**路由表**

| 路由   | 页面   | 功能点 | 谁能访问 | 从哪进入                               |
| ------ | ------ | ------ | -------- | -------------------------------------- |
| /login | 登录页 | §3.1   | 公开     | 未登录访问任何页面时被守卫送回（§3.2） |

其余页面没有登录态要求之分：`App.tsx` 用 `ProtectedRoute` 包住全部路由，只有 `/login` 标 `skipAuth`（§3.2）。路由由 `src/client/routes/index.ts` 按 `src/client/pages/*/index.tsx` 自动生成。

**组件树**

```text
App (src/client/App.tsx)
└── ProtectedRoute (src/client/components/ProtectedRoute/index.tsx)   → §3.2
    ├── Header (src/client/components/Header/index.tsx)
    │   ├── 导航按钮（终端 / 文档 / 邮件）
    │   └── 用户下拉：主题 · 语言（→ 个人设置 tech.frontend.md）· 退出登录  → §3.2
    └── 页面组件
Login (src/client/pages/Login/index.tsx)                                → §3.1（不包 Header）
└── Card > Form（邮箱 · 密码）> 提交按钮
```

**共享状态**

| 状态       | 类型   | 放哪                                  | 谁用                                               |
| ---------- | ------ | ------------------------------------- | -------------------------------------------------- |
| 当前用户   | 服务端 | `userStore.currentUser`               | `ProtectedRoute`、`Header`、各页面（归属与显示名） |
| 登录客户端 | 无状态 | `authStore`（better-auth 客户端封装） | `Login`、`Header`、启动时的 `getSession`           |

**约定**：登录、登出、查会话走 better-auth 的 React 客户端（`createAuthClient`），不经项目的 `@api` 装饰器——响应形状与错误形状都是它的，页面要自己 catch；其余接口照常 `@api`。文案一律 `settingStore.tr(...)`。当前用户由两处写入：SSR 水合（`index.server.tsx` 把 `ctx.user` 写进 `userStore`）和客户端启动时的 `store.auth.getSession()`（`src/client/index.client.tsx`）。

## 2. 决策与取舍

### 决策 1：登录直接用 better-auth 的 React 客户端，不包自己的接口

- **备选**：自己写 `@api('/api/login')`，后端再调 better-auth。
- **为什么选它**：cookie、跨站校验、错误码由 SDK 与服务端 handler 对齐，少一层契约。代价：`signInEmail` 的返回不是项目统一的 `{ data, error }` 约定，登录页要手写错误分支。
- **何时重新考虑**：登录前后要挂前端逻辑（埋点、二次验证）。

### 决策 2：客户端启动时总是再查一次会话，不只信 SSR 传入的用户

- **备选**：只用水合的 `currentUser`。
- **为什么选它**：SSR 的用户是首屏那一刻的；登出后按返回键回到缓存页、或在别的标签页登出，水合状态会撒谎。`getSession` 是公开接口，服务端那一请求又只查一次库（tech.md 决策 4）。代价：每次启动多一个请求。
- **何时重新考虑**：不需要。

### 决策 3：守卫是一个包裹全部路由的组件，而不是每页自判

- **备选**：每个页面组件自己 `useEffect` 判断 `currentUser`。
- **为什么选它**：一处判断、一处跳转，新页面自动受保护；来源页经 `location.state.from` 传给登录页。
- **何时重新考虑**：出现公开页与受保护页混排的复杂布局。

## 3. 功能点

### 3.1 登录页（spec §4.1）

一句话：输入邮箱与密码进入系统。入口见 §1 路由表。

**组件**：`src/client/pages/Login/index.tsx`——antd `Card` + `Form`（`email`、`password` 两个 `Form.Item`）+ 提交 `Button`；样式 `index.scss`。

**状态**

| 状态       | 类型   | 放哪                                           | 失效 / 更新时机                                 |
| ---------- | ------ | ---------------------------------------------- | ----------------------------------------------- |
| 当前用户   | 服务端 | `userStore.currentUser`                        | 登录成功写入；`getSession` 启动时覆盖；登出清空 |
| 登录请求中 | 客户端 | `useAsyncFn(authStore.signInEmail)` 的 loading | 请求期间 true，提交按钮 loading                 |
| 来源页     | 客户端 | `location.state.from`（守卫写入）              | 登录成功后用于跳转，然后消失                    |

**数据流**：一条直链——表单提交 → `authStore.signInEmail` → better-auth 客户端 → `/api/auth/sign-in/email` → 成功则 `userStore.currentUser = user` → `navigate(from ?? '/terminal')`。不画图。

**接口消费**：契约见 tech.api.md §1.1

| 接口                         | 触发     | loading 表现     | 失败处理                                        | 重试   |
| ---------------------------- | -------- | ---------------- | ----------------------------------------------- | ------ |
| POST /api/auth/sign-in/email | 提交表单 | 提交按钮 loading | `message.error('登录失败: <原因>')`，留在登录页 | 再提交 |

**UI 状态**

- **加载中**：提交按钮 loading；表单仍可见。
- **空数据**：不适用。
- **错误**：`message.error` 一条，带 better-auth 的 `error.message`（凭据错误、来源不受信、限流都是同一条路径）；表单不清空。
- **无权限**：不适用——公开页。

**交互**

- 已登录（`userStore.currentUser` 非空）进入 `/login` → 立即跳来源页或终端页。
- 邮箱、密码必填，antd `rules` 的提示文案走 `tr`；回车提交（`htmlType="submit"`）。
- 登录成功：跳 `location.state.from`，没有则 `/terminal`。
- 响应里若带 `redirect` 字段（服务端要求的跳转）→ 按它跳，不走上面的路径。

**交互时序**（登录成功）

```mermaid
sequenceDiagram
    autonumber
    participant U as 用户
    participant Form as Login 表单
    participant Auth as AuthStore
    participant User as userStore
    participant API as 后端<br/>/api/auth/sign-in/email

    U->>Form: 输入邮箱密码，回车
    Form->>Auth: signInEmail({ email, password })
    Auth->>API: POST（同源 cookie 由浏览器带）
    API-->>Auth: 200 { token, user } + Set-Cookie
    Auth->>User: currentUser = user
    Auth-->>Form: result
    Form->>Form: navigate(location.state.from ?? /terminal)
    Form-->>U: 进入终端页
```

### 3.2 路由守卫与用户菜单（spec §4.1、§4.3）

一句话：没登录就送去登录页；登录后在顶栏看到自己并退出。

**组件**：`src/client/components/ProtectedRoute/index.tsx`（守卫 + 挂 `Header`）、`src/client/components/Header/index.tsx`（头像 + 显示名的 `Dropdown`，菜单项：主题、语言、退出登录）。

**状态**

| 状态     | 类型   | 放哪                    | 失效 / 更新时机                      |
| -------- | ------ | ----------------------- | ------------------------------------ |
| 当前用户 | 服务端 | `userStore.currentUser` | 启动时 `getSession`、登录 / 登出时写 |
| 菜单开关 | 客户端 | antd `Dropdown`         | 点头像开，点外部关                   |

**接口消费**：契约见 tech.api.md §1.3、§1.4

| 接口                      | 触发                             | loading 表现       | 失败处理                                     | 重试     |
| ------------------------- | -------------------------------- | ------------------ | -------------------------------------------- | -------- |
| GET /api/auth/get-session | 客户端启动（`index.client.tsx`） | 无（渲染等它完成） | `currentUser` 为 null → 守卫送登录页         | 下次启动 |
| POST /api/auth/sign-out   | 菜单「退出登录」                 | 无                 | `currentUser` 仍被清空，守卫把页面送去登录页 | 再登录   |

**UI 状态**

- **加载中**：启动时先等 `getSession` 再 `hydrateRoot`——首屏 SSR 的 HTML 停在页面上直到会话结果回来。
- **空数据**：`currentUser` 为 null 时顶栏显示空头像（守卫同时已在送登录页的路上）。
- **错误**：登出请求失败不提示——本地状态照样清空。
- **无权限**：守卫本身就是无权限的处理：`navigate('/login', { state: { from }, replace: true })`。

**交互**

- 守卫：`useEffect` 里 `!skipAuth && !currentUser` → 送登录页并记来源页；`skipAuth` 只有 `/login`。
- 用户菜单：点头像 → 主题子菜单（开关）、语言子菜单（下拉）、分割线、退出登录；主题与语言的交互归 [个人设置](../settings/tech.frontend.md) §3.1。
- 退出登录：`await authStore.signOut({})` → `navigate('/login')`。

**交互时序**（退出登录）

```mermaid
sequenceDiagram
    autonumber
    participant U as 用户
    participant Menu as 用户菜单「退出登录」
    participant Auth as AuthStore
    participant User as userStore
    participant Guard as ProtectedRoute
    participant API as 后端<br/>/api/auth/sign-out

    U->>Menu: 点击
    Menu->>Auth: signOut({})
    Auth->>API: POST（带 cookie）
    API-->>Auth: 200 { success: true } + 清 cookie
    Auth->>User: currentUser = null
    Auth-->>Menu: 完成
    Menu->>Guard: navigate('/login')
    Guard->>U: 登录页（公开，不再跳转）
```

## 4. 测试范围

- **必须覆盖**：当前没有前端测试；若补，先补守卫——未登录访问受保护路由送 `/login` 并带 `from`，`skipAuth` 路由不跳。
- **不测与原因**：登录表单的渲染与 antd 校验（薄 UI，断言 brittle）；better-auth 客户端的行为归它的测试；登录链路由 e2e（真登录跑全链路）盖着。
