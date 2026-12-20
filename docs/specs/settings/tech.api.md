# 个人设置 · 接口契约

> 负责人：EverSeen　更新：2026-12-20
> 所属方案：[tech.md](tech.md)
>
> 这是前后端（及所有调用方）之间的握手：先定契约，两侧再并行开发。基线写完整契约；变更只写新增或变化的接口，写变更后的完整定义。不复述 spec，不写实现。小节标题就是接口清单，不另设摘要。每个接口都有全量字段的出入参示例，不省略。两个接口都要求登录（全局 AuthGuard），未登录 401 `{"error":"Unauthorized","redirect":"/login","message":"Authentication required"}`；DTO 校验失败 400 `{"error":"Validation failed","details":"<ajv 错误文本>"}`。

## 1. 接口定义

**偏好对象**（两个接口的响应形状相同）

| 字段                 | 类型     | 说明                                                                  |
| -------------------- | -------- | --------------------------------------------------------------------- |
| themeMode            | string   | `light` / `dark`                                                      |
| locale               | string   | 界面语言；永远是支持清单里的一个（库里存了清单外的值时回退 `en_US`）  |
| observabilityEnabled | boolean  | 可观测性开关（见 [可观测性](../observability/spec.md) §5.7）          |
| translations         | object   | 该语言的文案包（键 → 文本），目前 125 条                              |
| locales              | string[] | 支持的语言代码，升序；由服务端文案目录决定，目前 `["en_US", "zh_CN"]` |

```json
{
  "themeMode": "dark",
  "locale": "en_US",
  "observabilityEnabled": true,
  "translations": {
    "Theme": "Theme",
    "Language": "Language",
    "Terminal": "Terminal"
  },
  "locales": ["en_US", "zh_CN"]
}
```

（示例里的 `translations` 只列三条，实际是全部 125 条。）

### 1.1 GET /api/settings

- **用途**：读当前用户的偏好、文案包与支持的语言清单；没有偏好时按默认建一份
- **鉴权**：登录——只能读自己的
- **幂等**：是（首次调用会建行，那是补默认值，不是副作用语义）
- **模式**：同步
- **调用方**：SSR 的 `render`（有登录用户时，经预取通道自请求）；客户端启动时的兜底拉取（水合状态里没有文案包时）——tech.frontend.md §1

**请求**：无参数、无 body；带会话 cookie。

**响应**：200——§1 开头的偏好对象。

**错误**：401 未登录；500 读库失败。

### 1.2 PUT /api/settings

- **用途**：改当前用户的偏好（部分更新：只传要改的字段）
- **鉴权**：登录——`userId` 取自会话，改不了别人的
- **幂等**：是
- **模式**：同步
- **调用方**：顶栏的主题开关与语言下拉（tech.frontend.md §3.1）；可观测性开关目前靠手工调用

**请求**（全部字段；都可省略，省略的不动）

| 字段                 | 类型            | 必填 | 约束                                 | 说明          |
| -------------------- | --------------- | ---- | ------------------------------------ | ------------- |
| themeMode            | string \| null  | 否   | `light` / `dark`；null 回 400        |               |
| locale               | string \| null  | 否   | 必须在支持清单里（`locales` 的一个） | null 当作没传 |
| observabilityEnabled | boolean \| null | 否   |                                      | null 当作没传 |

```json
{ "themeMode": "light", "locale": "zh_CN", "observabilityEnabled": false }
```

**响应**：200——§1 开头的偏好对象（改动后的全部字段、对应语言的文案包与语言清单）。

```json
{
  "themeMode": "light",
  "locale": "zh_CN",
  "observabilityEnabled": false,
  "translations": {
    "Theme": "主题",
    "Language": "语言",
    "Terminal": "终端"
  },
  "locales": ["en_US", "zh_CN"]
}
```

**错误**

| HTTP | 何时                                                             | 调用方该怎么办                            |
| ---- | ---------------------------------------------------------------- | ----------------------------------------- |
| 400  | `themeMode` 不是 light / dark（含 null）、字段类型不对、多了字段 | 修正参数（前端静默，见 tech.frontend.md） |
| 400  | `locale` 不在支持清单里                                          | 从 `locales` 里选                         |
| 401  | 未登录                                                           | 先登录                                    |
| 500  | 写库失败                                                         | 界面留在新模式，下次启动回到旧值          |

```json
{
  "error": "Validation failed",
  "details": "data/themeMode must be equal to one of the allowed values"
}
```

```json
{ "error": "Unsupported locale: fr_FR" }
```

## 2. 通用约定

- **归属**：两个接口都不接 `userId`，一律取会话里的用户；不存在越权改别人偏好的入参。
- **默认值**：没有偏好行时两个接口都会先建一行（暗色、英文、开启可观测性），再读或再改。
- **语言清单**：以响应里的 `locales` 为准；加一种语言是服务端加一个文案目录，调用方不用改。
- **文案包**：只在响应里下发，键是英文原文本身（`tr(key)` 找不到时显示的就是键）。
