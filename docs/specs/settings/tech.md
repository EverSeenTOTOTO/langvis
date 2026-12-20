# 个人设置 · 技术方案

> 负责人：EverSeen　更新：2026-12-20
> 对应需求：[spec.md](spec.md)
> 分层：接口契约 → [tech.api.md](tech.api.md)；前端方案 → [tech.frontend.md](tech.frontend.md)

## 1. 概览

偏好是 `settings` 表里的一行，主键就是 `userId`，没有就按默认建一行。`SettingsController` 只做两件事：读（连同该语言的文案包和支持的语言清单一起返回）和部分更新（更新后发一个进程内信号 `settings.updated`，让可观测性模块按用户缓存的开关立刻失效）。文案不在前端打包：`LocaleService` 首次用到时扫 `src/server/locales/` 下的子目录，每个带 `translation.json` 的目录就是一种支持的语言（生产是 `dist` 里的副本），随设置接口下发，客户端的 i18next 拿到什么就用什么。

偏好跟账户走，所以打开页面时要取一次：SSR 的 `render` 在有登录用户时经预取通道（带转发 cookie 的自请求）拉一次，水合状态里就带着用户自己的主题、语言与文案，首屏不发闪；客户端启动后若水合状态里没有文案包（SSR 没取到、或纯客户端启动）再补拉一次。客户端那一侧，`SettingStore` 持有 `mode` / `lang` / `translations` / `locales`，顶栏的开关与下拉改它并顺手 `PUT`；`App.tsx` 按 `mode` 选 antd 的算法，`tr()` 按 `lang` 取文案。

```mermaid
flowchart LR
    SSR[index.server.tsx render] -- "有用户时 GET /api/settings" --> Store[SettingStore]
    Boot[index.client.tsx 启动] -. "水合无文案时补拉" .-> Store
    UI[Header 顶栏菜单<br/>主题开关 · 语言下拉] --> Store
    Store -- "GET / PUT /api/settings（登录）" --> Ctrl[SettingsController]
    Ctrl --> Svc[SettingsService]
    Svc --> PG[(PostgreSQL<br/>settings)]
    Svc --> Loc[LocaleService<br/>扫 locales/ 目录]
    Svc -. "settings.updated { userId }" .-> Flag[observability-flag<br/>按用户缓存]
    Store --> Theme[App.tsx<br/>antd 算法]
    Store --> I18n["i18next<br/>tr()"]
```

**不变量**

- 一个用户一行，主键 `userId`：读或改之前都先保证有行（没有就按默认建，并发首读时 `INSERT … ON CONFLICT DO NOTHING` 再读回），改动不会静默落在零行上，也不会撞主键。
- 两个接口的归属只来自会话（`req.user.id`）：没有可以改别人偏好的入参。
- 支持哪些语言由文案目录决定（`src/server/locales/<locale>/translation.json` 存在才算），前端不打包文案也不另列清单；改文案只改文件、重新构建（makefile 把它拷进 dist）。
- 设进去的 `locale` 必须在支持清单里（更新时校验，否则 400）；读出来时若库里存着清单外的语言（清单随目录变），按默认语言回文案。
- 偏好任何字段都是部分更新：没传的字段不动；`null` 与没传一回事（DTO 的可空是 ajv 对可选字段的类型要求，不是「置空」语义）。
- 改了偏好必发 `settings.updated`：可观测性开关的缓存靠它失效，否则改了不生效。
- i18next 是进程单例，SSR 的并发请求共享它：`tr()` 必须显式传 `lng`，不得依赖 `changeLanguage` 的全局状态；装文案（`addResourceBundle`）在切语言之前。

## 2. 决策与取舍

### 决策 1：偏好存库按账户，不用浏览器本地存储

- **备选**：localStorage / cookie 存在浏览器里。
- **为什么选它**：换设备、换浏览器不丢，终端将来也能读同一份；代价是每次打开要取一次、多一次主键查询。
- **何时重新考虑**：不需要。

### 决策 2：文案包随设置接口下发，前端不打包文案

- **备选**：文案打进前端 bundle；单独一个 `/api/i18n` 接口。
- **为什么选它**：改一个字不用重新构建前端；网页与任何共用这套 store 的客户端一处拿。代价：设置接口多返回一百多条文案（几 KB），以及文案文件必须在构建产物里（makefile 拷进 `dist/server/locales`）。
- **何时重新考虑**：文案多到几百 KB，或需要按需加载。

### 决策 3：默认值只在两处且一致

- **备选**：只靠数据库列默认值；只靠服务层常量。
- **为什么选它**：建行走服务层（`DEFAULT_SETTINGS` 显式给三个默认值），列默认值是迁移链建的库的兜底——两处必须一致（暗色、英文、开启），否则「哪一行是默认」会有两个答案。
- **何时重新考虑**：默认值要按部署配置。

### 决策 4：开关的缓存与失效走进程内信号

- **备选**：每次读开关查库；定时刷新。
- **为什么选它**：读开关的地方（记录器的信号处理器）是同步的，没有 await 的余地，必须读缓存；缓存脏的代价是「改了不生效」，所以改设置时发 `settings.updated` 让那一用户的缓存作废，下一次读再异步补。缓存与失效的实现归 [可观测性](../observability/tech.md)，本模块只负责发信号。
- **何时重新考虑**：多实例部署——进程内信号到不了别的实例，那时要换广播。

### 决策 5：不做设置页，控件放顶栏

- **备选**：独立设置页。
- **为什么选它**：三个偏好项，两个有控件、一个没界面；一页换两次点击不值。
- **何时重新考虑**：偏好项多到菜单放不下，或可观测性开关需要可视化。

### 决策 6：支持的语言由文案目录决定，不另列清单

- **备选**：服务端与客户端各写一张语言清单；配置文件。
- **为什么选它**：一份文案就是一个目录，目录本身就是清单——加一种语言只需加目录，少的是三处要同步的硬编码（服务端清单、客户端清单、dayjs 的二选一导入）。显示名由代码本身推出（`Intl.DisplayNames`），也不维护。唯一的例外是 dayjs 的日期本地化：locale 文件要静态 import 才能被打包，所以留一张可选的登记表（`DAYJS_LOCALES`），没登记的语言照常可用，只是日期格式不本地化。
- **何时重新考虑**：需要按部署裁剪语言清单——那时在配置里列要排除的，而不是回头写死要包含的。

### 决策 7：启动时在 SSR 取偏好，客户端只做兜底

- **备选**：只在客户端启动后取（首屏会先按默认主题渲染再切换，发闪）；SSR 里直接调服务层（SSR bundle 与 server bundle 模块态隔离，要新开一条缝）。
- **为什么选它**：SSR 本来就有带转发 cookie 的预取通道（页面级 `prefetch` 用的就是它），复用一次自请求就能让首屏拿到用户自己的主题与文案；客户端只在「水合状态里没有文案包」时补拉，正常路径零额外请求。代价：登录用户的每次页面加载多一次自请求。
- **何时重新考虑**：页面加载量大到这一次自请求可感知——那时改成在 SSR 入口直接注入偏好。

## 3. 代码地图

| 位置                                                                            | 职责                                                                                                                                                                    |
| ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/server/modules/settings/settings.controller.ts`                            | `GET` / `PUT /api/settings`：`userId` 取 `req.user.id`；`UnsupportedLocaleError` → 400                                                                                  |
| `src/server/modules/settings/application/settings.service.ts`                   | `DEFAULT_SETTINGS`；`getOrCreateSettings`；`updateSettings`（丢 null、校验语言、先保行、更新、发信号、读回）；`getSettingsWithTranslations`（清单外语言回退默认）       |
| `src/server/modules/settings/infrastructure/locale.service.ts`                  | 扫 `locales/` 子目录装文案；`isSupported` / `getTranslations` / `getSupportedLocales`；`UnsupportedLocaleError`                                                         |
| `src/server/modules/settings/infrastructure/persistence/settings.repository.ts` | `findByUserId`；`create` = `INSERT … ON CONFLICT DO NOTHING` 再读回；`updateByUserId`                                                                                   |
| `src/server/modules/settings/domain/port/settings.repository.port.ts`           | 仓储端口                                                                                                                                                                |
| `src/shared/entities/Settings.ts`                                               | `SettingsEntity`：`settings` 表，`@OneToOne` → `UserEntity`，`onDelete: CASCADE`                                                                                        |
| `src/shared/dto/controller/settings.dto.ts`                                     | `UpdateSettingsRequestDto`：`themeMode` 限两值、`locale` 字符串、开关布尔；可空（ajv 对可选字段的要求）；`additionalProperties: false`                                  |
| `src/server/shared/signal.ts`                                                   | 进程内信号总线，`settings.updated { userId }`                                                                                                                           |
| `src/server/shared/observability-flag.ts`                                       | 开关的按用户缓存，监听 `settings.updated` 失效（归可观测性模块）                                                                                                        |
| `src/server/locales/<locale>/translation.json`                                  | 文案文件；键是英文原文；目录名就是语言代码                                                                                                                              |
| `src/client/index.server.tsx`                                                   | SSR `render`：有用户时 `store.setting.fetchSettings()`，随后 `dehydra` 进 `__PREFETCHED_STATE__`                                                                        |
| `src/client/index.client.tsx`                                                   | 客户端启动：`getSession` 之后，水合状态无文案且有用户时补拉                                                                                                             |
| `src/client/store/modules/setting.ts`                                           | `SettingStore`：`mode` / `lang` / `translations` / `locales`（可水合）、`tr()`、`fetchSettings`、`updateSettings`、`toggleMode`、`setLang`、`localeLabel`、i18next 接线 |
| `src/client/components/Header/index.tsx`                                        | 主题开关与语言下拉（选项来自 `locales`，tech.frontend.md §3.1）                                                                                                         |
| `src/client/App.tsx`                                                            | `ConfigProvider` 按 `mode` 选 `darkAlgorithm` / `defaultAlgorithm`                                                                                                      |

**约定**：文案一律 `settingStore.tr('<英文原文>')`，键就是英文；新增一种语言 = 新建 `src/server/locales/<locale>/translation.json`（两份现有语言的键集要对称）；改设置的响应整体写回 store（服务端为准）；i18next 只经 `SettingStore` 碰。

## 4. 数据模型

**settings**

| 字段                 | 类型        | 说明                                                                 |
| -------------------- | ----------- | -------------------------------------------------------------------- |
| userId               | uuid, PK    | → `user.id`，`onDelete: CASCADE`（账户删，偏好跟着删）               |
| themeMode            | varchar(16) | `light` / `dark`，列默认 `dark`                                      |
| locale               | varchar(16) | 列默认 `en_US`；列上不约束取值，取值范围由文案目录决定（应用层校验） |
| observabilityEnabled | boolean     | 列默认 `true`；迁移 `1788134400015-ObservabilitySwitch` 加的列       |

表由迁移 `1788134400001-BaselineSchema` 建（当时只有前两列），开关列由 0015 追加。没有 `createdAt` / `updatedAt`。

**关键查询**

**Q1：按用户取偏好**（§5 场景 A、B）— 主键直查，1 行；`updateByUserId` 同样按主键。无其他查询。

**Q2：建行**（§5 场景 A）— `INSERT … ON CONFLICT ("userId") DO NOTHING` 后再按主键读回；并发首读时后到的那次插入被忽略，两边都读到同一行。

## 5. 核心流程

### 场景 A：读取偏好与文案（spec §4.4）

触发：SSR `render` 里有登录用户；或客户端启动时水合状态里没有文案包。

```mermaid
sequenceDiagram
    autonumber
    participant C as 客户端<br/>SettingStore.fetchSettings
    participant Ctrl as SettingsController
    participant Svc as SettingsService
    participant Loc as LocaleService
    participant PG as PostgreSQL<br/>settings

    C->>Ctrl: GET /api/settings（cookie，AuthGuard 已放行）
    Ctrl->>Svc: getSettingsWithTranslations(req.user.id)
    Svc->>Loc: initialize()（首次：扫 locales/ 子目录读文案）
    Svc->>PG: findByUserId
    alt 没有行
        Svc->>PG: INSERT … ON CONFLICT DO NOTHING，再读回
    end
    Svc->>Loc: 库里的 locale 在清单里？不在按 en_US
    Loc-->>Svc: 文案包 + 支持的语言
    Svc-->>Ctrl: { themeMode, locale, observabilityEnabled, translations, locales }
    Ctrl-->>C: 200
    C->>C: mode / lang / translations / locales 写入 store → antd 算法、i18next
```

**要点**：`LocaleService.initialize` 只跑一次，之后文案在内存里——改了文案文件要重启。`translations` 永远跟响应里的 `locale` 走，所以切语言的 `PUT` 响应就是新语言的文案包，客户端不必再取一次。SSR 那一次调用走的是预取通道（带转发 cookie 的自请求），与页面级 `prefetch` 同一条路。

**异常**：语言不在清单（库里存的）→ 回退默认语言，200；库里没有行且 `INSERT` 后读不回（并发删除）→ 500。

### 场景 B：切主题（spec §4.1）

触发：顶栏拨开关。切语言（spec §4.2）同一条链，只是字段换成 `locale`，多一步清单校验。

```mermaid
sequenceDiagram
    autonumber
    participant U as 用户
    participant Sw as Header 主题开关
    participant Store as SettingStore
    participant Ctrl as SettingsController
    participant Svc as SettingsService
    participant PG as PostgreSQL<br/>settings
    participant Flag as observability-flag

    U->>Sw: 拨开关
    Sw->>Store: toggleMode()
    Store->>Store: mode 先变（乐观）→ antd 立刻重渲染
    Store->>Ctrl: PUT /api/settings { themeMode }
    Ctrl->>Svc: updateSettings(userId, { themeMode })
    Svc->>Svc: getOrCreateSettings（确保有行）
    Svc->>PG: UPDATE settings WHERE userId
    Svc-)Flag: settings.updated { userId }（开关缓存作废）
    Svc->>PG: findByUserId（读回）
    Svc-->>Ctrl: settings + 文案包 + locales
    Ctrl-->>Store: 200 偏好对象
    Store->>Store: 再写一次 mode / translations（服务端为准）
```

**要点**：乐观更新——`mode` 在请求发出前就变了，界面零延迟；请求失败 `.catch(() => {})` 吞掉，界面停在新模式而库里是旧值，下次启动回到旧值（spec §4.1 的规则）。`settings.updated` 对主题与语言也发——消费方只有可观测性开关，多发的信号它只是多做一次缓存作废。

**异常**：DTO 校验失败（`themeMode` 不在两值内或为 null）→ 400，客户端静默；`locale` 不在清单 → 400 `Unsupported locale`，客户端 `console.warn`；写库失败 → 500，同上。

### 场景 C：关掉可观测性开关（spec §4.3）

触发：手工 `PUT /api/settings { "observabilityEnabled": false }`。链路与场景 B 相同；差别只在信号的消费方——`observability-flag` 的按用户缓存与失效由 [可观测性](../observability/tech.md) 实现（决策 4），本模块只负责发出 `settings.updated`。

### 场景 D：首屏的偏好（spec §4.4）

```mermaid
sequenceDiagram
    autonumber
    participant B as 浏览器
    participant SSR as index.server.tsx<br/>render
    participant Store as store（SSR 实例）
    participant API as /api/settings<br/>（自请求，带转发 cookie）
    participant Boot as index.client.tsx

    B->>SSR: GET /terminal（cookie）
    SSR->>Store: user.currentUser = ctx.user
    SSR->>Store: fetchSettings()
    Store->>API: GET /api/settings
    API-->>Store: 偏好 + 文案包 + locales
    Store->>Store: reaction → addResourceBundle（同步）→ tr() 可用
    SSR->>B: HTML（dehydra 的状态里有 mode / lang / translations / locales）
    B->>Boot: hydrate(__PREFETCHED_STATE__)
    Boot->>Boot: 有文案包 → 不再拉偏好，只 getSession
```

**要点**：装文案在切语言之前（`updateLocale`），`renderToString` 不等 `changeLanguage`；i18next 是单例，靠 `tr()` 显式传 `lng` 保证并发请求各取各的。客户端兜底：水合状态里 `translations` 为空且有登录用户时才再拉一次。

**异常**：SSR 那次自请求失败 → 记 error、按默认值渲染，客户端兜底补拉；两边都失败 → 默认值（暗色、英文）。

## 6. 非功能性设计

**性能与容量**：读与改各一次主键查询；文案包 125 条随接口一次给齐；登录用户的每次页面加载多一次自请求（决策 7）。

**缓存**：文案在服务进程内（`LocaleService`，首次读后）；可观测性开关的缓存与失效归 [可观测性](../observability/tech.md)（决策 4）。

**一致性与并发**：没有事务。`updateSettings` 是「保行 → UPDATE → 读回」三步，并发改同一用户的不同字段可能读到对方的中间态，但每一步都是按主键的整列写，不会写坏。并发首读建行由 `ON CONFLICT DO NOTHING` 兜住（Q2）。

**可用性与降级**：读失败 → SSR 按默认值渲染、客户端兜底补拉，再失败用默认值；写失败 → 界面留在新模式。

**安全**：归属只来自会话；`locale` 在应用层按文案目录校验，没有注入面。

## 7. 可观测性与运维

- **日志**：SSR 取偏好失败记 error。
- **开关与配置**：没有环境变量；支持的语言由文案目录决定。
- **运维**：加一种语言 → 新建 `src/server/locales/<locale>/translation.json` → `make build`（拷进 `dist/server/locales`）→ 重启；要日期也本地化再在 `SettingStore.DAYJS_LOCALES` 登记一行 import。改文案同理。重置某人的偏好 → `delete from settings where "userId" = …`，下次读按默认重建。

## 8. 测试范围

| 场景 / 规则                                                                                | 测试                                                     |
| ------------------------------------------------------------------------------------------ | -------------------------------------------------------- |
| `LocaleService` 从目录推出清单、不认识的语言不算支持                                       | `tests/server/modules/settings/locale.service.test.ts`   |
| `SettingsService` 的默认建行、改前保行、清单外语言拒绝、库里清单外语言回退默认、改后发信号 | `tests/server/modules/settings/settings.service.test.ts` |
| 仓储在真库上并发建行不撞主键、已有行不被覆盖                                               | `tests/e2e/settings.repository.test.ts`                  |

- **不测与原因**：i18next 与 antd 算法（第三方）；开关缓存的失效行为归可观测性模块的测试；SSR 的自请求（e2e 的 HTML 断言够用）。

## 9. 风险与待确认

- **R1 乐观更新失败静默**：界面与库不一致直到下次启动；量级小，接受。
- **R2 可观测性开关没有界面**：spec §2 的「不做」，待可观测性模块定。
- **R3 文案键集要对称**：两种语言的 `translation.json` 各自维护，少一个键就显示英文原文；没有机器检查。重新考虑条件：文案出错成为常态。

| 问题                     | 影响         | 负责人   | 状态                    |
| ------------------------ | ------------ | -------- | ----------------------- |
| 可观测性开关的界面（R2） | 只能经接口改 | EverSeen | 待定（见可观测性 §5.7） |
