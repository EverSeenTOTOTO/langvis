# 网页终端 · 前端方案

> 负责人：EverSeen　更新：2026-12-20
> 所属方案：[tech.md](tech.md)
>
> 基线写完整的前端设计；变更只写改动涉及的部分，且写变更后的完整内容，未变的章节整节删掉。不复述 spec，引用它的章节号。
> 按功能点组织：一个功能点 = 一个页面或一个交互，对应 spec §4.x，它的组件、状态、接口、UI 状态、交互全在这一节里。跨功能点的东西只在 §1 写一次。

## 1. 全局

**路由表**

| 路由      | 页面   | 功能点 | 谁能访问 | 从哪进入                       |
| --------- | ------ | ------ | -------- | ------------------------------ |
| /terminal | 终端页 | §3.1   | 已登录   | 顶部导航"Terminal"、首页重定向 |

终端页本身是空占位（`src/client/pages/Terminal/index.tsx` 渲染 `null`）——它只提供 `/terminal` 的权限壳与 Header 布局；画布挂在 App 顶层，与路由无关（决策 3）。

**组件树**

```text
App (src/client/App.tsx)
├── PersistentTerminal (src/client/components/PersistentTerminal.tsx)   → §3.1
│   ├── TerminalCanvas（xterm.js + FitAddon + WebSocket）
│   └── 全屏按钮
└── 路由页面（/terminal 的占位、/documents、/emails …）
```

**共享状态**

| 状态           | 类型   | 放哪                                  | 谁用             |
| -------------- | ------ | ------------------------------------- | ---------------- |
| 是否进过终端页 | 模块级 | `PersistentTerminal` 的 `booted` 标记 | 常驻层的挂载条件 |
| 当前路由       | 客户端 | react-router `useLocation`            | 常驻层的显隐     |

**约定**：xterm 与 FitAddon 动态 `import()`（首屏不加载终端库）；文案走 `settingStore.tr`；画布颜色写死（`#14161f` 底、`#c8cad8` 字），不跟 antd 主题——终端程序自己有主题。

## 2. 决策与取舍

### 决策 1：xterm.js 画布 ⇄ WebSocket ⇄ 服务端 PTY，不在浏览器里跑终端程序

- **备选**：浏览器内渲染 Ink（polyfill 地狱）、xterm 的 web 终端方案、自研 react-reconciler。
- **为什么选它**：见 tech.md 决策 1；前端这一侧只是画布，复杂度全在服务端。
- **何时重新考虑**：同 tech.md 决策 1。

### 决策 2：建连前等画布有尺寸，尺寸随变化即时同步

- **备选**：固定 80×24 启动，连上后再 resize。
- **为什么选它**：PTY 以 0×0 启动即白屏（容器尺寸未就绪时 `fit()` 会得到 0 列）；用 `requestAnimationFrame` 轮询到非零尺寸再 `fit()` 再建连，之后 `ResizeObserver` 监听容器（显隐切换、窗口调整、全屏）即时 `fit()` 并发 resize 帧。
- **何时重新考虑**：不需要。

### 决策 3：常驻层挂 App 顶层、首次访问后永不卸载

- **备选**：放在 `/terminal` 页面组件里随路由卸载。
- **为什么选它**：见 tech.md 决策 6；实现上用模块级 `booted` 标记 + `everVisited` state，首次 `visible` 时置真，之后 `display` 切换、`pointerEvents` 同步。
- **何时重新考虑**：内存或连接数成为问题。

### 决策 4：全屏目标是终端层本身，并锁键盘

- **备选**：全屏只包画布；不锁键盘。
- **为什么选它**：终端层全屏，Header 天然不在全屏元素内自动隐藏；浏览器保留键（Ctrl+W/T/N/R）只有 Keyboard Lock API 能截获，进入全屏时随行锁定——Ctrl+W 才能到达 xterm 做删词；退出（含长按 Esc）同步 `keyboard.unlock()`。
- **何时重新考虑**：不需要。

## 3. 功能点

### 3.1 终端画布（spec §4.1、§4.2、§4.3、§4.4）

一句话：画出一个跑在服务器上的 langvis 终端，按键送过去、输出画出来，断了自动重连，可全屏。入口见 §1 路由表。

**组件**：`src/client/components/PersistentTerminal.tsx`——外层 `PersistentTerminal`（常驻与显隐、全屏）+ 内层 `TerminalCanvas`（`@xterm/xterm` Terminal、`@xterm/addon-fit`、WebSocket、重连、启动提示、致命错误）；样式只引 xterm 的 css，其余内联。

**状态**

| 状态                | 类型   | 放哪                                         | 失效 / 更新时机                                                                                              |
| ------------------- | ------ | -------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| ws 连接             | 客户端 | `wsRef`（ref，不触发渲染）                   | `connect()` 建立并写入；close 时由重连逻辑替换                                                               |
| 重连次数            | 客户端 | `reconnectAttemptRef`                        | 每次退避 +1；`onopen` 清零                                                                                   |
| 收到过 PTY 输出     | 客户端 | `ptyAlive`（state）                          | 首条 `onmessage` 置真，之后不再变                                                                            |
| 致命错误            | 客户端 | `fatal`（state）                             | `connect()` 抛错（xterm 加载失败等）或服务端以 `4004` 关闭（终端程序缺失）时置真，整块换成原因 + reload 按钮 |
| 全屏状态            | 客户端 | `isFullscreen`（state）                      | `fullscreenchange` 事件                                                                                      |
| 是否挂载 / 是否可见 | 客户端 | `booted`（模块级）/ `everVisited`、`visible` | 首次进入 `/terminal` 挂载；路由变化切显隐                                                                    |

**数据流**

```mermaid
flowchart LR
    K[键盘 / 粘贴] --> X[xterm onData]
    X --> WS[WebSocket]
    WS --> SRV[服务端 PTY]
    SRV --> WS
    WS --> X2[xterm write]
    RO[ResizeObserver / onResize] -->|resize 帧| WS
    X3[onTitleChange] --> T[document.title]
    WS -- onclose --> RC[退避重连 1s·2ⁿ ≤ 15s]
    RC --> WS
```

**接口消费**：契约见 tech.md §3

| 接口                                      | 触发                     | loading 表现                         | 失败处理                                                                                                                      | 重试                        |
| ----------------------------------------- | ------------------------ | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| WS `/api/terminal/ws?cols&rows`（cookie） | 画布尺寸就绪后；每次重连 | 首条输出前显示「starting terminal…」 | close → 画布写一行黄色「connection lost, reconnecting…」；close 码 `4004`（终端程序缺失）→ 不重连，整块换成原因与 reload 按钮 | 自动退避重连；`4004` 不重连 |
| resize 帧 `{"type":"resize"}`             | `fit()` 后、`onResize`   | —                                    | 服务端吞掉；浏览器无感                                                                                                        | 下一次尺寸变化              |

**UI 状态**

- **加载中**：首条 PTY 输出前，画布中央一个呼吸点 + 「starting terminal…」（终端程序冷启动 1–3 秒黑屏无反馈）。
- **空数据**：不适用。
- **错误**：连接断开 → 画布内一行黄色提示 + 自动重连；致命错误（xterm 加载失败、服务端的终端程序缺失——以约定码 `4004` 关闭）→ 整块替换为「terminal failed: <原因>」与 reload 按钮；登录过期 → 每次 resize/重连都被 401，画布反复提示重连，直到用户去登录页。
- **无权限**：未登录不会走到这里——路由守卫先送登录页（见 [用户与登录](../user/tech.frontend.md) §3.2）。

**交互**

- 输入：xterm `onData` 原样发；连接未 OPEN 时丢弃。
- 输出：`onmessage` 原样 `write`；OSC 0/2 标题 → `document.title`（终端程序设的窗口标题成为标签页标题）。
- 尺寸：建连前 `requestAnimationFrame` 轮询到容器非零 → `fit()` → 带 `cols/rows` 建连；`onopen` 再发一次当前尺寸；`ResizeObserver` 在容器尺寸变化时 `fit()`（显隐切换后恢复、窗口调整、全屏）。
- 重连：`onclose` → 提示 → `min(1000·2^n, 15000)` 后重新 `connect()`；xterm 实例保留，输出续写。例外：关闭码 `TERMINAL_WS_CLOSE_CLI_MISSING`（4004）是服务端在说「终端程序不在」——重连只会得到同一句，直接进致命错误态。
- 全屏：右上角按钮 → `requestFullscreen()` 整个终端层 + `keyboard.lock(['KeyW','KeyT','KeyN','KeyR'])`；退出（含 Esc）→ `keyboard.unlock()`；按钮图标随 `fullscreenchange` 切换，tooltip 走 `tr`。
- 显隐：`visible = pathname === '/terminal' || startsWith('/terminal/')`；不可见时 `display: none` + `pointerEvents: none`，连接保持。

**交互时序**（首次进入终端页）

```mermaid
sequenceDiagram
    autonumber
    participant U as 用户
    participant P as PersistentTerminal
    participant C as TerminalCanvas
    participant X as xterm.js
    participant WS as WebSocket

    U->>P: 导航到 /terminal
    P->>P: booted = true，挂载 TerminalCanvas
    C->>C: 动态 import xterm / FitAddon
    C->>X: open(container)，挂 onData / onResize / onTitleChange
    C->>C: 等 container 非零尺寸 → fit()
    C->>WS: new WebSocket(ws://…/api/terminal/ws?cols&rows)
    WS-->>C: onopen → focus，再发 resize
    WS-->>C: 首条输出 → ptyAlive，启动提示消失
    C->>X: write(输出)
    U->>X: 敲键
    X->>WS: send(按键)
    U->>P: 切到 /documents
    P->>P: display none，连接与进程保留
    U->>P: 切回 /terminal
    P->>C: ResizeObserver → fit() → resize 帧
```

## 4. 测试范围

- **必须覆盖**：无——画布是薄 UI，重连与尺寸逻辑靠手验（打开 `/terminal`、刷新、切页回来、全屏、断网再恢复）。
- **不测与原因**：xterm 与 WebSocket 的行为归各自的测试；断线重连的退避数值不值得断言。
