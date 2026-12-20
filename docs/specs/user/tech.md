# 用户与登录 · 技术方案

> 负责人：EverSeen　更新：2026-12-20
> 对应需求：[spec.md](spec.md)
> 分层：接口契约 → [tech.api.md](tech.api.md)；前端方案 → [tech.frontend.md](tech.frontend.md)
>
> 本文 = 概览 + 后端。基线写完整的设计；变更只写改动涉及的部分，且写变更后的完整内容，未变的章节整节删掉。不复述 spec，也不复述其他层文件 — 链接过去。
> 标「可选」的章节按条件删，没标的是基线必填；变更在此之上再删掉所有未涉及的章节。

## 1. 概览

认证内核是 better-auth，langvis 不自己存密码也不自己签会话。`AuthService` 做两件事：把 better-auth 的 HTTP handler 原样透传到 `/api/auth/*`（`AuthProxyController`，公开——登录接口本身不能要求登录），以及实现 `AuthPort`，给全局 `AuthGuard`、`RequestIdMiddleware` 和 SSR 读「当前用户」。会话校验在 better-auth 那里每次打库，`AuthService` 按请求把它记忆化（`TraceContext.authMemo`）：一条请求链里中间件、守卫、控制器查 3–4 次，只打一次库。

用户、会话、凭据、验证四张表由 better-auth 的 TypeORM 适配器定义并迁移（`authMigrations` 排在应用迁移之前）；langvis 对用户表只读（`UserRepository` 三个查询），偏好另在 `settings` 表（见 [个人设置](../settings/tech.md)）。

```mermaid
flowchart LR
    WEB[浏览器<br/>Login 页 · AuthStore] -- "POST /api/auth/*（公开）" --> Proxy[AuthProxyController]
    CLI[CLI<br/>LangvisClient.signIn] -- "POST /api/auth/*（公开）" --> Proxy
    Proxy --> BA[better-auth handler]
    BA --> PG[(PostgreSQL<br/>user · session · account)]
    REQ[任何 /api 请求] --> MW[RequestIdMiddleware]
    MW --> Guard[AuthGuard]
    Guard --> Ctrl[控制器]
    MW -. "getSessionId" .-> Auth[AuthService<br/>AuthPort]
    Guard -. "isAuthenticated · getUser" .-> Auth
    SSR[SsrMountHook<br/>SSR 首屏] -. "getUser" .-> Auth
    Auth -. "getSession（按请求记忆化）" .-> BA
```

**不变量**

- 除 `@Public()` 路由外，所有 `/api/*` 都经 `AuthGuard`；`@Public()` 只有三处——`AuthProxyController`（整棵 `/api/auth/*`，鉴权由 better-auth 自管）、收信推送、健康探针（`HealthController`）。
- 会话 cookie 由 better-auth 独家签发与校验；langvis 不解析、不另存会话——`AuthPort` 的所有方法都把 cookie 头原样交给它，入参是字符串，不感知 express。
- 同一请求内同 cookie 的会话查询只打一次库（`TraceContext.authMemo`）；没有请求上下文（WebSocket 握手、后台事件）时直查、不记忆。
- 用户表的 schema 归 better-auth 的迁移；应用侧只读，不写、不加列。
- 未登录访问受保护接口一律 401，body 固定带 `redirect: /login`。

## 2. 决策与取舍

### 决策 1：认证内核用 better-auth，不手写

- **备选**：bcrypt + 自建 session 表 + 自签 cookie；Passport + express-session。
- **为什么选它**：密码哈希、会话轮换与续期、跨站请求校验（受信来源）、cookie 属性（HttpOnly / SameSite / https 下 `__Secure-`）、生产态限流都是现成的，还自带 React 客户端与 Node handler，终端也只用打它的 HTTP 接口。代价：用户表的 schema 归它，迁移链里多一个来源。
- **何时重新考虑**：需要它不支持的登录方式（LDAP、硬件密钥）。

### 决策 2：`/api/auth/*` 整棵透传，不包一层自己的登录接口

- **备选**：自己写 `POST /api/login` / `logout`，内部调 better-auth 的 api。
- **为什么选它**：better-auth 的客户端 SDK 直接打这些路径，终端也是；包一层只是多一份契约、多一处要同步的错误形状。代价：响应形状归它（tech.api.md 按实测照抄）。
- **何时重新考虑**：需要在登录前后挂自己的逻辑（审计、限流策略、登录通知）——那时在 `AuthProxyController.proxy` 前后加，而不是换接口。

### 决策 3：全局守卫 + 显式 `@Public()` 例外

- **备选**：每个控制器各自 `@UseGuards(AuthGuard)`。
- **为什么选它**：默认安全——新接口忘了任何标注也是要登录的；例外必须写出来，一眼能数清（目前三处）。
- **何时重新考虑**：不需要。

### 决策 4：会话校验按请求记忆化

- **备选**：每次直查；进程级缓存。
- **为什么选它**：一条请求链会查 3–4 次库，开发环境经隧道 RTT 可观；进程级缓存在登出或换号时会脏。请求级 ALS 的生命周期刚好——登出、换号下一请求即刻生效。
- **何时重新考虑**：不需要。

### 决策 5：用户表只读、不扩字段

- **备选**：在 `user` 表加列；另建 profile 表。
- **为什么选它**：偏好已经在 `settings` 表；better-auth 的实体定义不归我们改，加列会在它的迁移与应用迁移之间制造分歧。
- **何时重新考虑**：需要更多账户属性（那时建自己的表，以 `userId` 关联）。

### 决策 6：会话期限用默认（7 天，每天续期）

- **备选**：显式配置 `expiresIn`（如 30 天）。
- **为什么选它**：2026-12-20 拍板——终端的 cookie 持久化在本地文件，7 天内总会有一次使用；不引入一个要维护的数字。
- **何时重新考虑**：终端经常在不动它的情况下掉登录。

### 决策 7：模型目录接口归基础设施，与注册表同处

- **备选**：留在 user 模块（原状——它曾是设置页的数据源，顺手放在了那里）；独立成模块。
- **为什么选它**：它读的是模型注册表本身，归 user 模块只是历史；基础设施模块已经挂着健康探针这个先例，放在注册表旁边不用新开模块，也不再让 user 模块依赖 `MODEL_REGISTRY_PORT`。
- **何时重新考虑**：模型目录需要按用户或会话裁剪（那时它有了业务语义，再回到模块里）。

## 3. 代码地图

| 位置                                                                    | 职责                                                                                                                                                                                                                                                                                  |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/server/modules/user/infrastructure/auth.service.ts`                | `AuthService implements AuthPort`：构造 better-auth 实例（TypeORM 适配器、邮箱密码、受信来源）；`getSessionData` 按请求记忆化                                                                                                                                                         |
| `src/server/modules/user/auth-proxy.controller.ts`                      | `@Public() @Controller('auth')`：`@All('*path')` 把 raw req/res 交给 `toNodeHandler(handler)`                                                                                                                                                                                         |
| `src/server/modules/user/domain/port/auth.port.ts`                      | `AuthPort`：`getSession` / `getSessionId` / `getUser` / `getUserId` / `isAuthenticated` / `handler`                                                                                                                                                                                   |
| `src/server/modules/user/user.controller.ts`                            | `GET /api/users`、`/:id`、`/email/:email`（只读查询，无调用方）                                                                                                                                                                                                                       |
| `src/server/modules/user/application/user.service.ts`                   | `UserService`：转发 `UserRepositoryPort` 三个查询                                                                                                                                                                                                                                     |
| `src/server/modules/user/infrastructure/persistence/user.repository.ts` | `UserRepository`：better-auth 实体（`entities[2]`）的 find / findOneBy                                                                                                                                                                                                                |
| `src/server/infrastructure/model-registry/models.controller.ts`         | `GET /api/models?type=`：`ModelRegistryPort.getGroupedModelsByType`；挂在 `InfraModule`（决策 7）                                                                                                                                                                                     |
| `src/server/infrastructure/health/health.controller.ts`                 | `@Public()` 健康探针——公开路由的第三处                                                                                                                                                                                                                                                |
| `src/server/modules/user/user.module.ts`                                | 装配控制器与 `USER_REPOSITORY`；`AUTH_PORT` 在 `infra.module.ts` 以 `useExisting: AuthService` 提供                                                                                                                                                                                   |
| `src/server/guards/auth.guard.ts`                                       | 全局 `AuthGuard`：`@Public()` 放行 → `isAuthenticated` → `getUser` → `req.user`、`TraceContext.userId`                                                                                                                                                                                |
| `src/server/middleware/requestId.ts`                                    | `RequestIdMiddleware`（全部 `/api` 路由）：追踪标识只算一次（`req.id` 先定再进 `TraceContext.run`，日志与响应头同一个值）、`getSessionId` 进日志 meta、`X-Request-Id`；访问日志的请求头任何环境都不落 cookie / authorization；请求结束发 `http.response`（可观测性落 request_traces） |
| `src/server/middleware/ssr.ts`                                          | SSR 首屏：`resolveUser(authService.getUser)` → `RenderContext.user`                                                                                                                                                                                                                   |
| `src/server/infrastructure/database/datasource-options.ts`              | `entities: [...entities, …]`、`migrations: [...authMigrations, ...appMigrations]`、`migrationsRun: true`                                                                                                                                                                              |
| `src/server/db-migrations/1788134400002-RestoreAuthUniqueIndexes.ts`    | 补回 synchronize 时代被删的两个唯一索引（`IDX_user_email`、`IDX_session_token`）                                                                                                                                                                                                      |
| `src/client/store/modules/auth.ts`                                      | `AuthStore`：better-auth React 客户端的薄封装（signIn / signOut / getSession）                                                                                                                                                                                                        |
| `src/client/store/modules/user.ts`                                      | `UserStore.currentUser`（服务端状态，SSR 水合）                                                                                                                                                                                                                                       |
| `src/client/pages/Login/index.tsx`                                      | 登录页（tech.frontend.md §3.1）                                                                                                                                                                                                                                                       |
| `src/client/components/ProtectedRoute/index.tsx`                        | 路由守卫（tech.frontend.md §3.2）                                                                                                                                                                                                                                                     |
| 终端 `packages/core-shell/src/langvis/client.ts`（fork）                | `signIn` → `/api/auth/sign-in/email`；cookie 持久化到 `~/.langvis/cookies.json`；`sessionUser` 查登录态                                                                                                                                                                               |

**约定**：`@Public()` 必须带注释说明为什么公开；`AuthPort` 方法入参是 cookie 头字符串；401 的形状由 `AuthGuard` 一处决定；账户 id 是 better-auth 生成的 32 位随机串，不是 `generateId`；日志的请求头白名单（`SAFE_HEADERS`）不含 cookie。

## 4. 数据模型

四张认证表由 `@hedystia/better-auth-typeorm` 的实体定义、由它的迁移建（`authMigrations` 先于应用迁移执行）；langvis 不改它们。

**user**

| 字段          | 类型              | 说明                           |
| ------------- | ----------------- | ------------------------------ |
| id            | text, PK          | better-auth 生成的 32 位随机串 |
| name          | text, not null    | 显示名                         |
| email         | text, not null    | 唯一索引 `IDX_user_email`      |
| emailVerified | boolean, not null | 恒 false（没有验证流程）       |
| image         | text, null        | 头像地址                       |
| createdAt     | timestamp         | better-auth 给值               |
| updatedAt     | timestamp         | better-auth 给值               |

**session**

| 字段                  | 类型           | 说明                                              |
| --------------------- | -------------- | ------------------------------------------------- |
| id                    | text, PK       |                                                   |
| token                 | text, not null | 唯一索引 `IDX_session_token`；cookie 里带的就是它 |
| expiresAt             | timestamp      | 建立时 = now + 7 天；续期时更新                   |
| ipAddress             | text, null     | 建立时的来源 IP                                   |
| userAgent             | text, null     | 建立时的 User-Agent                               |
| userId                | text, not null | → user.id                                         |
| createdAt / updatedAt | timestamp      |                                                   |

**account**：登录凭据，一行一个（`provider = 'credential'`），存密码哈希；langvis 不读它。**verification**：邮箱验证令牌，没有验证流程所以一直是空表。

**关键查询**

**Q1：会话校验**（§5 场景 B）— 由 better-auth 执行：按 cookie 里的 token 查 `session` 并 JOIN `user`，命中 `IDX_session_token`，1 行；过期即视为无会话。每请求最多一次（记忆化）。

**Q2：用户查询**（`GET /api/users/email/:email`）— 命中 `IDX_user_email`，1 行；`GET /api/users` 全表扫（生产 1 行；开发库因 e2e 夹具有上百行，仍是毫秒级）。

## 5. 核心流程

没有 langvis 自己维护的状态字段——会话的「有效 / 过期」由 `session.expiresAt` 决定，归 better-auth；业务口径见 spec §4.4。

### 场景 A：网页登录（spec §4.1）

```mermaid
sequenceDiagram
    autonumber
    participant Page as Login 页面
    participant Store as AuthStore<br/>better-auth client
    participant Proxy as AuthProxyController
    participant BA as better-auth handler
    participant PG as PostgreSQL<br/>user · account · session

    Page->>Store: signInEmail({ email, password })
    Store->>Proxy: POST /api/auth/sign-in/email（@Public）
    Proxy->>BA: toNodeHandler 透传 req / res
    BA->>PG: 按 email 查 user，校验 account 里的密码哈希
    alt 凭据不匹配
        BA-->>Store: 401 INVALID_EMAIL_OR_PASSWORD
        Store-->>Page: result.error
        Page->>Page: message.error（登录失败: …）
    else 匹配
        BA->>PG: INSERT session（expiresAt = now + 7 天）
        BA-->>Store: 200 { token, user } + Set-Cookie
        Store->>Store: userStore.currentUser = user
        Store-->>Page: result
        Page->>Page: navigate(来源页 / 终端页)
    end
```

**要点**：浏览器同源请求自动带 cookie，之后的受保护接口不用再传任何东西。`redirect` 字段是 better-auth 的，页面不用。`/api/auth/*` 不经项目的 DTO 管道，shared 里也没有对应的 DTO 类——形状由 better-auth 的 zod 校验。

**异常**：来源不在受信清单 → 403 `INVALID_ORIGIN`（反代场景 Origin 与进程本地 host 不同，靠 `BETTER_AUTH_TRUSTED_ORIGINS`）；生产态触发认证库限流 → 429；数据库不可达 → 500，页面按 `error.message` 提示。

### 场景 B：受保护请求的会话校验（spec §4.4）

```mermaid
sequenceDiagram
    autonumber
    participant C as 客户端<br/>浏览器 / 终端
    participant MW as RequestIdMiddleware
    participant Auth as AuthService
    participant TC as TraceContext<br/>请求级 ALS
    participant Guard as AuthGuard
    participant PG as PostgreSQL<br/>session · user

    C->>MW: GET /api/…（cookie）
    MW->>TC: TraceContext.run（traceId、authMemo 空）
    MW->>Auth: getSessionId(cookie)
    Auth->>TC: 读 authMemo
    TC-->>Auth: 未命中
    Auth->>PG: better-auth api.getSession（按 token 查 session JOIN user）
    PG-->>Auth: session + user
    Auth->>TC: 写 authMemo { cookie, data }
    Auth-->>MW: token → req.log 带 sessionId
    MW->>Guard: next()
    Guard->>Auth: isAuthenticated(cookie)
    Auth->>TC: 读 authMemo
    TC-->>Auth: 命中（同 cookie）
    Auth-->>Guard: true
    Guard->>Auth: getUser(cookie)（同样命中，不查库）
    Auth-->>Guard: user
    Guard->>Guard: req.user = user，TraceContext.userId
    Guard-->>C: 放行 → 控制器
```

**要点**：`authMemo` 是在 `TraceContext.run` 之后的 store 上，`RequestIdMiddleware` 先于一切 `/api` 路由执行，所以守卫与控制器都命中。记忆化对「无会话」同样生效（`data: null` 也是结果），未登录的请求也只查一次。`req.user` 是 better-auth 的 user 对象，控制器从中取 `id` 作归属判断。

**异常**：没带 cookie → `getSessionId` 抛错被中间件吞掉（日志不带 sessionId），守卫 `isAuthenticated` 得 false → 401 `redirect: /login`；`getSession` 本身抛错（库不可达）→ 守卫包成 401 `Check Authentication failed: …`。

### 场景 C：SSR 首屏取当前用户（spec §4.4）

```mermaid
sequenceDiagram
    autonumber
    participant B as 浏览器
    participant Hook as SsrMountHook<br/>catch-all GET
    participant Auth as AuthService
    participant Render as index.server.tsx<br/>render
    participant Store as store（SSR 实例）

    B->>Hook: GET /terminal（cookie）
    Hook->>Auth: getUser(cookie)（ssrRequestContext 已记忆化）
    Auth-->>Hook: user
    Hook->>Render: render({ req, user })
    Render->>Store: user.currentUser = user
    Render->>Render: dehydra → window.__PREFETCHED_STATE__
    Render-->>B: HTML（含水化状态）
    B->>B: 客户端启动：hydrate 后再 getSession 一次
```

**要点**：SSR bundle 与 server bundle 模块态隔离，会话在 server 侧进程内解析后经 `RenderContext.user` 传入，不让 SSR 入口经 HTTP 自往返。客户端启动时仍调一次 `getSession`（tech.frontend.md §2 决策 2）——那是一个新请求、新的记忆化上下文。

**异常**：SSR 期间 `getUser` 抛错 → `resolveUser` 吞掉记 error、`user` 为 null，首屏按未登录渲染，客户端启动时的 `getSession` 再定。

### 场景 D：终端登录（spec §4.2）

```mermaid
sequenceDiagram
    autonumber
    participant CLI as CLI<br/>initializeLangvis（env 邮箱密码）
    participant Client as LangvisClient<br/>core-shell（fork）
    participant Proxy as AuthProxyController
    participant BA as better-auth handler
    participant FS as ~/.langvis/cookies.json

    CLI->>Client: signIn(LANGVIS_EMAIL, LANGVIS_PASSWORD)
    Client->>Proxy: POST /api/auth/sign-in/email
    Proxy->>BA: 透传
    BA-->>Client: 200 + Set-Cookie
    Client->>FS: persistCookies()
    Client-->>CLI: 完成
    CLI->>Client: 之后每次 API / SSE 请求
    Client->>Client: ensureFetch：从 cookie 文件装 cookie jar 再发
```

**要点**：终端与服务端 PTY 宿主场景共用同一个客户端——宿主会注入浏览器会话，此时不落盘、不覆写本地 cookie 文件（`client.ts` 的注入分支）。`sessionUser()` 把登录邮箱缓存在进程里，未登录为 null。

**异常**：凭据错误 → 401，终端提示；本地没有 cookie 文件或已过期 → 启动时若有环境变量就重新登录，否则提示「login required」退出（没有 `/login` 命令，见 [终端](../cli-bridge/spec.md) §7）。

## 6. 非功能性设计

**安全**：密码由 better-auth 哈希后存 `account`（算法归它）；cookie `HttpOnly`、`SameSite=Lax`，`BETTER_AUTH_URL` 为 https 时名字带 `__Secure-` 前缀并加 `Secure`；跨站请求由 better-auth 按 `BETTER_AUTH_TRUSTED_ORIGINS` 校验 Origin，不在清单的 POST 一律 403；错误凭据不区分邮箱与密码；`SAFE_HEADERS` 白名单保证 cookie 不进访问日志；`get-session` 的响应里带 `session.token`（better-auth 的形状），调用方不要把它落日志。

**性能**：记忆化后每请求 ≤1 次会话查询；better-auth 的续期（`updateAge` 默认 1 天）只在过期过半时写一次库。

**可用性与降级**：数据库不可达时 `isAuthenticated` 回 false → 全部登录态接口 401；没有绕过守卫的降级路径。

**兼容**：`RestoreAuthUniqueIndexes`（迁移 0002）修回 synchronize 时代被删的两个唯一索引——纯迁移链建的库没有列默认值，e2e 夹具要显式给 `user` 的 NOT NULL 字段。

## 7. 可观测性与运维

- **日志**：访问日志带 `traceId`、`sessionId`、`userId`（`TraceContext`），不带 cookie；SSR 的 `resolveUser` 失败记 error。
- **指标与告警**：没有专门的登录指标。
- **开关与配置**：`BETTER_AUTH_SECRET`（会话签名密钥，换了全员下线）、`BETTER_AUTH_URL`（对外基址，决定 cookie 的 Secure 属性）、`BETTER_AUTH_TRUSTED_ORIGINS`（受信来源，逗号分隔；反代场景必须含公网地址与终端所在的来源）。三者都在 `.env.example` 里有样例。
- **运维**：建账户 `curl -X POST …/api/auth/sign-up/email`；重置密码没有流程，直接改库；踢人下线 = 删 `session` 行或换密钥。

## 8. 测试范围

- **必须覆盖**：`UserRepository` 三个查询（`tests/server/modules/user/application/user.service.test.ts`）；`RequestIdMiddleware` 的请求上下文与 `sessionId` 进日志（`tests/server/middleware/requestId.test.ts`）；`AuthGuard` 对 `@Public()` 的放行与未登录 401、`AuthService` 的同 cookie 记忆化——**目前没有单测**，靠 e2e（`tests/e2e/baseline.test.ts` 等经真登录跑全链路）间接盖着，是缺口。
- **不测与原因**：better-auth 自身（密码哈希、CSRF、cookie、限流）——它的测试盖着；SSR 水化（`index.server.tsx`）——需要真浏览器，e2e 的 HTML 断言够用。

## 9. 风险与待确认

- **R1 `GET /api/users*` 三个接口空转**：无调用方，返回含邮箱的全部账户资料；任何登录用户可调——单用户部署无实际影响，spec §7 拍板先留着。
- **R2 没有密码找回**：密码丢了只能改库——单人部署接受。
- **R3 终端的 cookie 文件即凭据**：`~/.langvis/cookies.json` 明文存放会话令牌（HttpOnly 只防页面脚本，防不了文件系统）；7 天过期缩小窗口。接受。

| 问题                     | 影响       | 负责人   | 状态 |
| ------------------------ | ---------- | -------- | ---- |
| AuthGuard / 记忆化缺单测 | 回归无保护 | EverSeen | 待补 |
