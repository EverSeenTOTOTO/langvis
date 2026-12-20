# 用户与登录 · 接口契约

> 负责人：EverSeen　更新：2026-12-20
> 所属方案：[tech.md](tech.md)
>
> 这是前后端（及所有调用方）之间的握手：先定契约，两侧再并行开发。基线写完整契约；变更只写新增或变化的接口，写变更后的完整定义。不复述 spec，不写实现。小节标题就是接口清单，不另设摘要。每个接口都有全量字段的出入参示例，不省略。
> `/api/auth/*` 由 better-auth 直接处理，响应形状是它的（下文按实测照抄，HTTP 状态码是 200 / 401 / 422，不是 Nest 的 `statusCode` 形状）；其余接口未登录一律 401，DTO 校验失败一律 400 `{"error":"Validation failed","details":"<ajv 错误文本>"}`。

## 1. 接口定义

**账户对象**（登录、查会话、用户查询接口里的 `user`）

| 字段          | 类型             | 说明                                                 |
| ------------- | ---------------- | ---------------------------------------------------- |
| id            | string           | 认证库生成的 32 位随机串（不是 `generateId` 的格式） |
| name          | string           | 显示名                                               |
| email         | string           | 邮箱，唯一                                           |
| emailVerified | boolean          | 恒为 false（没有验证流程，不影响使用）               |
| image         | string \| null   | 头像地址，目前恒为 null                              |
| createdAt     | string (ISO8601) | 建户时刻                                             |
| updatedAt     | string (ISO8601) | 最后更新                                             |

```json
{
  "id": "loM9SzLVTU8MUkgJCDM9d8JaDqZGxArZ",
  "name": "EverSeen",
  "email": "owner@example.com",
  "emailVerified": false,
  "image": null,
  "createdAt": "2026-12-19T17:57:12.804Z",
  "updatedAt": "2026-12-19T17:57:12.804Z"
}
```

**会话 cookie**（登录与注册成功时由 `Set-Cookie` 下发，登出时清除）

`better-auth.session_token=<令牌>; Max-Age=604800; Path=/; HttpOnly; SameSite=Lax`——部署在 https 下（`BETTER_AUTH_URL` 为 https）名字带 `__Secure-` 前缀并多一个 `Secure` 属性。Max-Age 604800 即 7 天；持续使用时每天续一次。

### 1.1 POST /api/auth/sign-in/email

- **用途**：邮箱密码登录，建立会话
- **鉴权**：公开
- **幂等**：否——每次成功都新建一个会话（多端登录互不影响）
- **模式**：同步
- **调用方**：登录页（tech.frontend.md §3.1，经 better-auth 的 React 客户端）；终端首次启动（fork 的 `core/auth.ts` `initializeLangvis`，邮箱与密码来自 `LANGVIS_EMAIL` / `LANGVIS_PASSWORD`）

**请求**（全部字段）

| 字段     | 类型   | 必填 | 约束      | 说明 |
| -------- | ------ | ---- | --------- | ---- |
| email    | string | 是   | 邮箱格式  |      |
| password | string | 是   | 至少 6 位 |      |

```json
{ "email": "owner@example.com", "password": "correct-horse-battery" }
```

**响应**：200（全部字段）+ `Set-Cookie`

| 字段     | 类型    | 说明                               |
| -------- | ------- | ---------------------------------- |
| redirect | boolean | 恒为 false（认证库的字段，无跳转） |
| token    | string  | 会话令牌，与 cookie 里的相同       |
| user     | object  | §1 开头的账户对象                  |

```json
{
  "redirect": false,
  "token": "ROrcpYrFN1sYx2uCznPDVKn3nvLTprbA",
  "user": {
    "id": "loM9SzLVTU8MUkgJCDM9d8JaDqZGxArZ",
    "name": "EverSeen",
    "email": "owner@example.com",
    "emailVerified": false,
    "image": null,
    "createdAt": "2026-12-19T17:57:12.804Z",
    "updatedAt": "2026-12-19T17:57:12.804Z"
  }
}
```

**错误**

| HTTP | 何时                                                  | 调用方该怎么办                           |
| ---- | ----------------------------------------------------- | ---------------------------------------- |
| 401  | 邮箱不存在、密码错误、密码不足 6 位——一律同一个错误码 | 提示登录失败，不重试                     |
| 403  | 请求来源不在受信来源清单（`INVALID_ORIGIN`）          | 核对服务端 `BETTER_AUTH_TRUSTED_ORIGINS` |
| 429  | 认证库的生产态限流                                    | 稍后再试                                 |

```json
{ "code": "INVALID_EMAIL_OR_PASSWORD", "message": "Invalid email or password" }
```

### 1.2 POST /api/auth/sign-up/email

- **用途**：建账户并直接登录（负责人用，没有界面）
- **鉴权**：公开
- **幂等**：否——同一邮箱第二次回 422
- **模式**：同步
- **调用方**：负责人手工调用（curl 等）

**请求**（全部字段）

| 字段     | 类型   | 必填 | 约束      | 说明   |
| -------- | ------ | ---- | --------- | ------ |
| email    | string | 是   | 邮箱格式  |        |
| password | string | 是   | 至少 6 位 |        |
| name     | string | 是   | 非空      | 显示名 |

```json
{
  "email": "owner@example.com",
  "password": "correct-horse-battery",
  "name": "EverSeen"
}
```

**响应**：200（全部字段）+ `Set-Cookie`（同 §1.1）

| 字段  | 类型   | 说明              |
| ----- | ------ | ----------------- |
| token | string | 会话令牌          |
| user  | object | §1 开头的账户对象 |

```json
{
  "token": "Ck58V0yNMcFkRzBia2ACnwLl1p1w2UyU",
  "user": {
    "id": "loM9SzLVTU8MUkgJCDM9d8JaDqZGxArZ",
    "name": "EverSeen",
    "email": "owner@example.com",
    "emailVerified": false,
    "image": null,
    "createdAt": "2026-12-19T17:57:12.804Z",
    "updatedAt": "2026-12-19T17:57:12.804Z"
  }
}
```

**错误**：422 邮箱已存在 `{"code":"USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL","message":"User already exists. Use another email."}`——换邮箱或直接登录；403 / 429 同 §1.1。

### 1.3 POST /api/auth/sign-out

- **用途**：作废当前会话
- **鉴权**：公开（没带 cookie 时也回成功，无事可做）
- **幂等**：是
- **模式**：同步
- **调用方**：顶栏用户菜单「退出登录」（tech.frontend.md §3.2）；终端

**请求**：无 body；带会话 cookie。

**响应**：200，并清掉三个 cookie（`better-auth.session_token`、`better-auth.session_data`、`better-auth.dont_remember`，`Max-Age=0`）

```json
{ "success": true }
```

### 1.4 GET /api/auth/get-session

- **用途**：查当前会话与账户
- **鉴权**：公开
- **幂等**：是
- **模式**：同步
- **调用方**：网页启动时的 `authStore.getSession()`（tech.frontend.md §2 决策 2）；终端校验登录态

**请求**：无参数；带会话 cookie。

**响应**：200——有会话时（全部字段；`session.token` 是凭据本身，调用方不要落日志）

| 字段              | 类型             | 说明                       |
| ----------------- | ---------------- | -------------------------- |
| session.id        | string           | 会话 id                    |
| session.token     | string           | 会话令牌（与 cookie 相同） |
| session.expiresAt | string (ISO8601) | 过期时刻                   |
| session.createdAt | string (ISO8601) | 建立时刻                   |
| session.updatedAt | string (ISO8601) | 最后续期时刻               |
| session.ipAddress | string           | 建立时的来源 IP，可空      |
| session.userAgent | string           | 建立时的 User-Agent        |
| session.userId    | string           | 所属账户                   |
| user              | object           | §1 开头的账户对象          |

```json
{
  "session": {
    "id": "cWRJCMDq1zegOiuHssX2CkgNtTXTkam7",
    "expiresAt": "2026-12-26T17:57:14.128Z",
    "token": "ROrcpYrFN1sYx2uCznPDVKn3nvLTprbA",
    "createdAt": "2026-12-19T17:57:14.128Z",
    "updatedAt": "2026-12-19T17:57:14.128Z",
    "ipAddress": "",
    "userAgent": "curl/8.21.0",
    "userId": "loM9SzLVTU8MUkgJCDM9d8JaDqZGxArZ"
  },
  "user": {
    "id": "loM9SzLVTU8MUkgJCDM9d8JaDqZGxArZ",
    "name": "EverSeen",
    "email": "owner@example.com",
    "emailVerified": false,
    "image": null,
    "createdAt": "2026-12-19T17:57:12.804Z",
    "updatedAt": "2026-12-19T17:57:12.804Z"
  }
}
```

无会话或已过期：200，正文是字面量 `null`

```text
null
```

### 1.5 GET /api/users

- **用途**：全部账户的资料
- **鉴权**：登录
- **幂等**：是
- **模式**：同步
- **调用方**：当前没有调用方（spec §7：先留着）

**请求**：无参数、无 body。

**响应**：200——账户对象数组（目前只有一个账户）

```json
[
  {
    "id": "loM9SzLVTU8MUkgJCDM9d8JaDqZGxArZ",
    "name": "EverSeen",
    "email": "owner@example.com",
    "emailVerified": false,
    "image": null,
    "createdAt": "2026-12-19T17:57:12.804Z",
    "updatedAt": "2026-12-19T17:57:12.804Z"
  }
]
```

**错误**：401 未登录——body 见 §1.6。

### 1.6 GET /api/users/\:id

- **用途**：按 id 取一个账户
- **鉴权**：登录
- **幂等**：是
- **模式**：同步
- **调用方**：当前没有调用方（spec §7：先留着）

**请求**：路径参数 `id`（账户 id）；无 body。

```json
{ "id": "loM9SzLVTU8MUkgJCDM9d8JaDqZGxArZ" }
```

**响应**：200——§1 开头的账户对象（形状同 §1.5 的数组元素）。

**错误**：401 未登录（所有登录态接口同一个 body）；404 账户不存在。

```json
{
  "error": "Unauthorized",
  "redirect": "/login",
  "message": "Authentication required"
}
```

```json
{ "error": "User not found" }
```

### 1.7 GET /api/users/email/\:email

- **用途**：按邮箱取一个账户
- **鉴权**：登录
- **幂等**：是
- **模式**：同步
- **调用方**：当前没有调用方（spec §7：先留着）

**请求**：路径参数 `email`；无 body。

```json
{ "email": "owner@example.com" }
```

**响应**：200——§1 开头的账户对象。

**错误**：401、404 同 §1.6。

### 1.8 GET /api/models

- **用途**：模型目录——按服务商分组的可用模型，供终端列模型
- **鉴权**：登录
- **幂等**：是
- **模式**：同步
- **调用方**：终端（`LangvisClient` 列模型）；曾是的设置页数据源，页面已不存在

**请求**：查询参数（全部字段；多余的参数被忽略）

| 字段 | 类型   | 必填 | 约束                  | 说明                 |
| ---- | ------ | ---- | --------------------- | -------------------- |
| type | string | 否   | 模型类型，默认 `chat` | 不认识的类型回空数组 |

```json
{ "type": "chat" }
```

**响应**：200——服务商分组数组，每组全部字段

| 字段                 | 类型     | 说明                        |
| -------------------- | -------- | --------------------------- |
| providerId           | string   | 服务商 id（配置里的）       |
| providerName         | string   | 服务商显示名                |
| models               | object[] | 该服务商下该类型的模型      |
| models[].id          | string   | `<providerId>:<模型码>`     |
| models[].name        | string   | 显示名                      |
| models[].multimodal  | boolean  | 是否多模态                  |
| models[].contextSize | integer  | 上下文窗口（token），可缺省 |

```json
[
  {
    "providerId": "localhost",
    "providerName": "localhost",
    "models": [
      {
        "id": "localhost:qwen3.5-9b",
        "name": "Qwen 3.5 9B",
        "multimodal": true,
        "contextSize": 8192
      },
      {
        "id": "localhost:qwen3.6-27b",
        "name": "Qwen 3.6 27B",
        "multimodal": true,
        "contextSize": 262000
      }
    ]
  },
  {
    "providerId": "openrouter",
    "providerName": "OpenRouter",
    "models": [
      {
        "id": "openrouter:example-model",
        "name": "Example Model",
        "multimodal": false,
        "contextSize": 200000
      }
    ]
  }
]
```

**错误**：401 同 §1.6。类型不认识：200 `[]`。

## 2. 通用约定

- **鉴权**：除 `/api/auth/*`（认证库自管）与收信推送外，全部要求登录（全局 AuthGuard）。401 的 body 固定为 `{"error":"Unauthorized","redirect":"/login","message":"Authentication required"}`。
- **凭据**：会话只在 cookie 里；接口不接受也不返回除 §1.1 / §1.2 / §1.4 之外的令牌。`redirect` 字段是认证库的，langvis 不用。
- **DTO 校验**：langvis 自己的接口（§1.5–§1.8 的查询参数）校验失败回 400 `{"error":"Validation failed","details":"<ajv 错误文本>"}`。
- **账户 id**：认证库生成的 32 位随机串，不是 `generateId` 前缀格式；其他模块的 `userId` 列存的就是它。
