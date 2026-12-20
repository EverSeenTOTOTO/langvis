# 个人设置 · 前端方案

> 负责人：EverSeen　更新：2026-12-20
> 所属方案：[tech.md](tech.md)　接口：[tech.api.md](tech.api.md)
>
> 基线写完整的前端设计；变更只写改动涉及的部分，且写变更后的完整内容，未变的章节整节删掉。不复述 spec，引用它的章节号。
> 按功能点组织：一个功能点 = 一个页面或一个交互，对应 spec §4.x，它的组件、状态、接口、UI 状态、交互全在这一节里。跨功能点的东西只在 §1 写一次。

## 1. 全局

**路由表**：没有自己的页面——控件挂在所有带顶栏的页面上（除 `/login` 外全部，见 [用户与登录](../user/tech.frontend.md) §1）。

**组件树**

```text
Header (src/client/components/Header/index.tsx)
└── 用户下拉（头像 + 显示名）
    ├── 「主题」子菜单 > Switch（亮 / 暗）      → §3.1
    ├── 「语言」子菜单 > Select（简体中文 / English） → §3.1
    └── 退出登录                                  → 用户与登录 tech.frontend.md §3.2
App (src/client/App.tsx)
└── ConfigProvider（algorithm 按 setting.mode）  → §3.1 的消费方
```

**共享状态**

| 状态       | 类型   | 放哪                                      | 谁用                                  |
| ---------- | ------ | ----------------------------------------- | ------------------------------------- |
| 主题模式   | 服务端 | `settingStore.mode`（`@hydrate`）         | `App.tsx`、`Header`、各页面的暗色判断 |
| 界面语言   | 服务端 | `settingStore.lang`（`@hydrate`）         | `tr()`、`Header` 的下拉当前值         |
| 文案包     | 服务端 | `settingStore.translations`（`@hydrate`） | i18next 资源（经 `reaction`）         |
| 支持的语言 | 服务端 | `settingStore.locales`（`@hydrate`）      | `Header` 语言下拉的选项               |

**约定**：文案一律 `settingStore.tr('<英文原文>')`——键就是英文，找不到时显示键本身；`lang` 或 `translations` 一变，store 里的 `reaction` 先 `addResourceBundle` 再 `changeLanguage`，并按登记表导入 dayjs 的 locale（`DAYJS_LOCALES`，没登记的语言只是日期不本地化）。四个字段都标了 `@hydrate`：SSR 在有登录用户时取过偏好（tech.md 决策 7），水合状态里就是用户自己的值；客户端启动时若水合状态里没有文案包且有用户，才补拉一次（`index.client.tsx`）。语言的显示名由代码推出（`localeLabel` → `Intl.DisplayNames`），选项来自 `locales`，前端不维护语言清单。

## 2. 决策与取舍

### 决策 1：切换是乐观更新，先改界面再保存

- **备选**：等 `PUT` 回来再改界面。
- **为什么选它**：主题与语言的切换是肉眼盯着看的，等一个网络往返会显得卡；失败不回滚是代价——下次启动自然回到库里那个值。
- **何时重新考虑**：出现「保存一直失败而用户以为存上了」的实际困扰。

### 决策 2：控件放顶栏菜单，不做设置页

- **备选**：`/settings` 页面。
- **为什么选它**：两项偏好、两次点击；与退出登录同在一个菜单里，入口只有一处。
- **何时重新考虑**：偏好项多到菜单放不下。

### 决策 3：语言选项与显示名都从服务端来，前端不维护清单

- **备选**：前端写一张语言表（原状：`SUPPORTED_LOCALES`）。
- **为什么选它**：文案目录在服务端，清单只能在那里是对的；显示名由语言代码经 `Intl.DisplayNames` 推出，连一张对照表都省了。代价：推不出时显示代码本身。
- **何时重新考虑**：需要自定义显示名。

## 3. 功能点

### 3.1 顶栏偏好控件（spec §4.1、§4.2）

一句话：拨一下换明暗，选一下换语言，顺手保存。入口见 §1 组件树。

**组件**：`src/client/components/Header/index.tsx` 的用户下拉——`Switch`（`checked = mode === 'dark'`）、`Select`（options 来自 `settingStore.locales`，显示名 `localeLabel`）；消费方 `src/client/App.tsx` 的 `ConfigProvider`。

**状态**

| 状态       | 类型   | 放哪                        | 失效 / 更新时机                         |
| ---------- | ------ | --------------------------- | --------------------------------------- |
| 主题模式   | 服务端 | `settingStore.mode`         | `toggleMode` 立刻改；`PUT` 响应再写一次 |
| 界面语言   | 服务端 | `settingStore.lang`         | `setLang` 立刻改；`PUT` 响应再写一次    |
| 文案包     | 服务端 | `settingStore.translations` | `PUT` 响应写入；`reaction` 推给 i18next |
| 支持的语言 | 服务端 | `settingStore.locales`      | 设置响应写入                            |
| 菜单开关   | 客户端 | antd `Dropdown`             | 点头像开，点外部关                      |

**数据流**

```mermaid
flowchart LR
    Sw[主题 Switch] -->|toggleMode| Store[SettingStore.mode]
    Sel[语言 Select] -->|setLang| Store2[SettingStore.lang]
    Store --> App[App.tsx ConfigProvider<br/>dark / default 算法]
    Store --> Store3[updateSettings → PUT /api/settings]
    Store2 --> I18n[i18next.changeLanguage<br/>+ dayjs locale]
    Store2 --> Store3
    Store3 -->|响应：mode · lang · translations| Store
    Store3 --> Store2
```

**接口消费**：契约见 tech.api.md §1.1、§1.2

| 接口              | 触发                                     | loading 表现   | 失败处理                                            | 重试     |
| ----------------- | ---------------------------------------- | -------------- | --------------------------------------------------- | -------- |
| PUT /api/settings | 拨主题开关、选语言                       | 无             | 主题：`.catch(() => {})` 静默；语言：`console.warn` | 再切一次 |
| GET /api/settings | SSR `render`（有用户时）；客户端启动兜底 | 无（渲染等它） | SSR 失败记 error 按默认值渲染；客户端失败用默认值   | 下次启动 |

**UI 状态**

- **加载中**：无 loading 态——切换即时。
- **空数据**：文案包为空（语言不认识）时界面显示英文键名。
- **错误**：保存失败不提示（见上表）。
- **无权限**：不存在——登录即可，且顶栏只在登录后出现。

**交互**

- 主题：`Switch` 的 `checked` 即暗色；`onClick` 阻止冒泡让菜单不关；`onChange` → `toggleMode()`。
- 语言：`Select` 列出 `settingStore.locales`，显示名由 `localeLabel` 推出（简体中文 / English）；`onChange` → `setLang(value)`。
- 两者的 `PUT` 响应把 `mode` / `lang` / `translations` 整体写回 store——服务端为准。

**交互时序**（切语言）

```mermaid
sequenceDiagram
    autonumber
    participant U as 用户
    participant Sel as 语言 Select
    participant Store as SettingStore
    participant I18n as i18next
    participant API as 后端<br/>PUT /api/settings

    U->>Sel: 选「简体中文」
    Sel->>Store: setLang('zh_CN')
    Store->>Store: lang = 'zh_CN'
    Store->>I18n: reaction → changeLanguage('zh_CN')
    Store->>API: PUT { locale: 'zh_CN' }
    API-->>Store: 200 { lang: zh_CN, translations: 中文文案包 }
    Store->>I18n: addResourceBundle + changeLanguage
    I18n-->>U: 全部文案切到中文
```

### 3.2 可观测性开关（spec §4.3）

没有前端：只能手工调 `PUT /api/settings { "observabilityEnabled": … }`（tech.api.md §1.2）。界面待可观测性模块定（tech.md §9 R6）。

## 4. 测试范围

- **必须覆盖**：当前没有前端测试；若补，先补 `SettingStore`——`lang` 变化触发 i18next 切换与 dayjs locale、`PUT` 响应整体写回 store。
- **不测与原因**：顶栏控件的渲染与 antd `Dropdown` 行为（薄 UI，断言 brittle）；i18next 自身。
