# 网页终端 · 技术方案

> 负责人：EverSeen　更新：2026-12-20
> 对应需求：[spec.md](spec.md)
> 分层：前端方案 → [tech.frontend.md](tech.frontend.md)。没有接口契约文件：唯一的服务端面是一条 WebSocket（`GET /api/terminal/ws`），形状在 §3 一句话说清。
>
> 本文是「网页终端」的基线技术方案（概览 + 后端）。

## 1. 概览

服务端是一个 `TerminalServer`：挂在 http server 的 `upgrade` 事件上，把 `/api/terminal/ws` 的升级请求接住，校验 cookie 里的会话，准备一个工作目录，用 `@lydell/node-pty` 以该目录拉起终端程序（fork 仓的构建产物 `bundle/gemini.js`，用当前 node 跑），然后把 WebSocket 与伪终端对接：浏览器发来的文本写进 PTY，PTY 的输出原样回传，一条 JSON 控制帧 `{"type":"resize"}` 例外走 `resize`。终端程序访问 langvis 用注入的 cookie（环境变量），对它而言与本地手跑没有区别。

客户端是一个常驻的 `PersistentTerminal`：首次进入 `/terminal` 后挂载、永不卸载，xterm.js 画布 ⇄ WebSocket；路由切换只改显隐，断线按退避重连。

```mermaid
flowchart LR
    X[xterm.js<br/>PersistentTerminal] <-- "ws 文本双向" --> WS[WebSocketServer<br/>noServer · upgrade]
    WS <-- "pty.write / onData" --> PTY[node-pty<br/>xterm-256color]
    PTY --> CLI[终端程序 bundle/gemini.js<br/>env: LANGVIS_SESSION_COOKIE]
    CLI -- "HTTP / SSE（注入的 cookie）" --> API[langvis /api/*]
    WS -. "鉴权" .-> Auth[AuthPort.getUser]
    WS -. "工作目录" .-> WS2[WorkspacePort<br/>generateEphemeralPath]
```

**不变量**

- 未通过会话校验的升级请求一律 401，且不启动任何进程；鉴权在 `upgrade` 处理器里手动做——express 中间件与 Nest 守卫都不覆盖 upgrade。
- 一条 WebSocket = 一个 PTY = 一个终端程序进程；断开、出错、退出三者任一发生即结束进程并清理会话表。
- 注入的 cookie 只走环境变量，不落盘：终端程序的 cookie 层在 `LANGVIS_SESSION_COOKIE` 命中时不读写 `~/.langvis/cookies.json`（见 [终端桥接](../cli-bridge/tech.md) 决策 9）。
- `__Secure-` 前缀的 cookie 注入时必须补 `; Secure`：浏览器 Cookie 头不带属性，而终端程序的 tough-cookie 按 RFC6265bis 拒存无 Secure 属性的 `__Secure-` 名。
- 终端程序的 `LANGVIS_SERVER_URL` 必须与浏览器同协议（`X-Forwarded-Proto`），否则 https 下 Secure cookie 无法存取，终端程序裸奔 401。
- 关停时必须显式 `closeAll()`：upgraded socket 不被 `httpServer.closeAllConnections()` 追踪，Nest 的 dispose 又先于 shutdown 钩子——不先终结它们，整个关停链卡死。
- 终端程序缺失在升级前判定：升级后先送一行人话、再以约定码 `TERMINAL_WS_CLOSE_CLI_MISSING`（值见 §3）关闭；浏览器据此停止重连并显示原因，普通 close 一律重连。

## 2. 决策与取舍

### 决策 1：终端程序跑在服务器的 PTY 里，浏览器只做画布

- **备选**：浏览器内跑终端程序（Ink 的 web 渲染 / xterm 的 web 方案 / 自研 react-reconciler）；网页保留消息式对话界面。
- **为什么选它**：两次调研的结论——Ink 在浏览器里要 polyfill 地狱、node-pty 在 bun 下会被 SIGHUP 杀子进程、自研 reconciler 等于重写渲染层；而"服务器跑同一个终端程序 + xterm 画布"让网页与本地零差异，对话界面的维护只剩一处。代价：每个打开的页面占一个服务器进程。
- **何时重新考虑**：需要离线可用的网页终端，或单机要承载数百个并发终端。

### 决策 2：升级请求上手动鉴权，不走中间件

- **备选**：在 express 层加一个 `/api/terminal` 的鉴权中间件；用 Nest 的 WS 网关。
- **为什么选它**：express 中间件不覆盖 upgrade 请求，Nest 的 `WsAdapter` 要为一条连接引入整套网关抽象；手动调 `AuthPort.getUser(cookie)` 一行，与其他接口的鉴权同一个端口、同一份记忆化。
- **何时重新考虑**：终端之外还有别的 WebSocket 需要鉴权（那时抽一个 upgrade 鉴权中间件）。

### 决策 3：一连接一进程，断开即杀，不做会话保持

- **备选**：服务端保持 PTY 在后台存活，浏览器重连时重新接上（tmux 式）。
- **为什么选它**：终端程序本身按工作目录绑定会话并重放历史，重连后用户看到的仍是同一会话——保持 PTY 只是为了保住未发送的输入与进行中的流式输出，不值一个常驻进程与一整套超时回收。代价：进行中的流式输出在重连后要靠服务端作业流的从头回放补回来（终端程序订阅即回放在途作业）。
- **何时重新考虑**：重连期间丢失进行中输出成为实际困扰。

### 决策 4：工作目录每服务进程一个临时目录，除非显式配置

- **备选**：固定目录（如 `~/langvis-workspace`）。
- **为什么选它**：终端程序按目录绑定会话，固定目录意味着同一台机器上所有部署实例（本地 dev、e2e、服务器）都往同一个会话链上写——实例间会互串。每进程一个 `/tmp/langvis-workspace/ws_<id>` 把它们隔开；`LANGVIS_CLI_CWD` 显式指定时优先（重启不换新，终端重连 resume 同一会话）。代价：服务重启后网页终端落在新会话上，旧会话经终端的会话浏览器找回。
- **何时重新考虑**：多用户或一个用户要多个固定工作区。

### 决策 5：cookie 注入，而不是让终端在 PTY 里登录

- **备选**：终端程序启动时弹登录框让用户再登一次；服务端代签一枚长期令牌。
- **为什么选它**：浏览器已经有会话，再登一次是重复摩擦；代签令牌要新造一种凭据。注入现有 cookie 零新概念，终端程序的 cookie 层本来就支持"宿主注入优先、不落盘"。代价：cookie 明文出现在子进程的环境变量里（`/proc/<pid>/environ`，同用户可读）——单用户部署接受。
- **何时重新考虑**：服务器多用户。

### 决策 6：终端层常驻、显隐切换

- **备选**：随路由卸载重挂（每次进入重新建连、重启进程）。
- **为什么选它**：终端冷启动 1–3 秒黑屏，切去文档页看一眼再回来就重来一次不可接受；常驻层的代价只是离开终端页后仍占一个进程与连接。
- **何时重新考虑**：内存或连接数成为问题（那时加"离开 N 分钟后断开"）。

### 决策 7：终端程序缺失时升级后送提示再关，而不是在握手阶段拒绝

- **备选**：升级前回 503（浏览器只看到握手失败，看不到原因）；照常 spawn 让 PTY 启动即退（浏览器无限「connection lost」）。
- **为什么选它**：原因要显示给人，只有先把 WebSocket 建起来才有一条能写字的通道；约定关闭码让浏览器把这类关闭与网络断开区分开——前者重连只会得到同一句。
- **何时重新考虑**：不需要。

## 3. 代码地图

| 位置                                                       | 职责                                                                                                                                                                             |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/server/terminal/terminal.server.ts`                   | `TerminalServer`：`attach(httpServer)` 挂 upgrade；`extractSessionCookie`（含 `__Secure-` 补 Secure）；`resolveCwd`；`handleConnection`（spawn、对接、resize、清理）；`closeAll` |
| `src/shared/constants/terminal.ts`                         | `TERMINAL_WS_CLOSE_CLI_MISSING = 4004`：终端程序缺失的约定关闭码，服务端与浏览器共用                                                                                             |
| `src/server/index.ts`                                      | `terminal.attach(server)`（listen 之后）；关停链里 `server.close()` → `terminal.closeAll()` → `server.closeAllConnections()` → `nestApp.close()`                                 |
| `src/server/infrastructure/infra.module.ts`                | 把 `TerminalServer` 作为 provider 装进 `InfraModule`（全局）                                                                                                                     |
| `src/server/infrastructure/workspace/workspace.service.ts` | `generateEphemeralPath()`：`<rootDir>/ws_<id>`（与 CLI 的 cwd 约定同源）                                                                                                         |
| `src/client/components/PersistentTerminal.tsx`             | 常驻终端层 + `TerminalCanvas`（xterm、FitAddon、WebSocket、重连、全屏）——tech.frontend.md §3.1                                                                                   |
| `src/client/pages/Terminal/index.tsx`                      | `/terminal` 路由的占位（维持权限壳与 Header 布局；画布在 App 顶层）                                                                                                              |
| `src/client/App.tsx`                                       | `<PersistentTerminal />` 挂在 App 顶层，与路由无关                                                                                                                               |
| fork 仓 `packages/core-shell/src/langvis/client.ts`        | 终端程序侧的注入消费：`LANGVIS_SESSION_COOKIE` → 内存 jar，不落盘                                                                                                                |

**服务端面**：`GET /api/terminal/ws?cols=<n>&rows=<n>`（WebSocket；cookie 鉴权；子协议无）。浏览器 → 服务端：UTF-8 文本原样写入 PTY，唯 `{"type":"resize","cols":n,"rows":n}` 走 `resize`；服务端 → 浏览器：PTY 输出原样文本帧。错误：未登录 → `HTTP/1.1 401`（升级被拒，浏览器收到 close）；工作目录备置失败 → 500；终端程序缺失 → 升级成功、收到一行红字提示后以关闭码 `4004` 关闭（不启动进程）。

**环境变量**（三者都在 `.env.example` 里有注释样例）：`LANGVIS_CLI_PATH`（终端程序入口，缺省 `<cwd>/../langvis-cli/bundle/gemini.js`；设置时给绝对路径——相对路径按终端的工作目录解析）、`LANGVIS_CLI_CWD`（固定工作目录，缺省每进程一个临时目录）、`LANGVIS_SERVER_URL`（终端程序访问服务端的基址，缺省由 `X-Forwarded-Proto` + `Host` 拼出）。

**约定**：PTY 与终端程序的 `TERM` 都是 `xterm-256color`；注入 env 在 `process.env` 之上追加 `LANGVIS_*`、`GEMINI_CLI_TRUST_WORKSPACE=true`、`TERM`；`sessions: Map<WebSocket, IPty>` 是关停时唯一能找到 upgraded socket 的地方。

## 4. 数据模型

没有表。进程内状态只有 `TerminalServer.sessions`（活跃 ws ⇄ PTY）与 `defaultCliCwd`（首次解析后缓存的目录 Promise）。磁盘上只有临时工作目录（`/tmp/langvis-workspace/ws_<id>`，不清理，随系统重启消失）。

## 5. 核心流程

### 场景 A：建立终端（spec §4.1）

```mermaid
sequenceDiagram
    autonumber
    participant B as 浏览器<br/>PersistentTerminal
    participant SRV as http server<br/>upgrade 事件
    participant TS as TerminalServer
    participant Auth as AuthPort
    participant PTY as node-pty
    participant CLI as 终端程序<br/>bundle/gemini.js

    B->>SRV: GET /api/terminal/ws?cols=120&rows=40（cookie）
    SRV->>TS: upgrade(req, socket, head)
    TS->>Auth: getUser(req.headers.cookie)
    alt 无会话
        TS-->>B: HTTP/1.1 401，socket.destroy()
    else 有会话，但终端程序缺失
        TS-->>B: 升级完成 → 红字提示「terminal program not found」→ close(4004)，浏览器显示原因不再重连
    else 有会话
        TS->>TS: resolveCwd()（LANGVIS_CLI_CWD 或每进程一个临时目录）
        TS->>PTY: spawn(process.execPath, [cliEntry()], { cwd, env, cols, rows })
        Note over TS,CLI: env 含 LANGVIS_SESSION_COOKIE（补 Secure）、LANGVIS_SERVER_URL、TERM
        PTY->>CLI: 进程启动
        TS->>TS: sessions.set(ws, proc)
        TS-->>B: 升级完成，ws OPEN
        CLI->>CLI: 按注入 cookie 免登录，按 cwd 绑定会话，渲染界面
        CLI-->>B: PTY 输出 → ws → xterm 画布
    end
```

**要点**：终端程序是否存在在升级前就查（`fs.access`），结果随连接传进 `handleConnection`——缺失时不开 PTY，先送提示再关。`resolveColsRows` 从查询参数取尺寸，非法值回 80×24；浏览器在画布尺寸就绪并 `fit()` 之后才带尺寸建连，避免 PTY 以 0×0 启动白屏。`LANGVIS_SERVER_URL` 优先取服务端 env，否则 `${x-forwarded-proto ?? 'http'}://${host}`。

**异常**：cwd 备置失败（`LANGVIS_CLI_CWD` 指向不可创建路径）→ 500 并销毁 socket，不静默挂起 upgrade；PTY 启动后立即退出 → `onExit` 关闭 ws，浏览器按断线重连。

### 场景 B：输入、输出与尺寸（spec §4.2）

```mermaid
sequenceDiagram
    autonumber
    participant X as xterm.js
    participant WS as WebSocket
    participant TS as TerminalServer
    participant PTY as node-pty
    participant CLI as 终端程序

    X->>WS: onData(按键 / 粘贴文本)
    WS->>TS: message（文本）
    TS->>PTY: proc.write(文本)
    PTY->>CLI: 标准输入
    CLI-->>PTY: 标准输出（含 OSC 0/2 标题序列）
    PTY-->>TS: onData
    TS-->>WS: send(输出)
    WS-->>X: write(输出)；onTitleChange → document.title
    X->>X: ResizeObserver → fit.fit()
    X->>WS: onResize → {"type":"resize","cols","rows"}
    WS->>TS: message（控制帧）
    TS->>PTY: proc.resize(cols, rows)
```

**要点**：控制帧用前缀 `{"type":"resize"` 快速判定再解析，其余一律当输入——终端程序自己输出的 JSON 不会被误判（方向不同）。PTY 已退出后到达的 resize（master fd 已关）会抛 EBADF，必须吞掉：冒泡成 uncaughtException 会崩整个服务进程。

**异常**：ws 非 OPEN 时丢弃 PTY 输出；resize 失败只记不抛。

### 场景 C：断开与重连（spec §4.3）

```mermaid
sequenceDiagram
    autonumber
    participant B as 浏览器<br/>TerminalCanvas
    participant TS as TerminalServer
    participant PTY as node-pty（旧）
    participant PTY2 as node-pty（新）
    participant CLI2 as 终端程序（新进程）

    PTY--xTS: 进程退出 / 网络断开
    TS->>TS: sessions.delete(ws)
    TS-->>B: ws close
    B->>B: 画布提示「connection lost, reconnecting…」，退避 1s·2^n（≤15s）
    B->>TS: 新的 upgrade（场景 A）
    TS->>PTY2: spawn（同一 cwd）
    PTY2->>CLI2: 启动 → 按目录找回最新会话 → 重放历史 → 订阅在途作业回放
    CLI2-->>B: 历史与在途增量画到新画布
```

**要点**：重连是全新的进程与画布状态（xterm 实例保留，输出续写）；终端程序的恢复能力决定用户看到什么——历史靠消息快照重放，进行中的输出靠作业流回放。

**异常**：连续重连失败一直按退避重试，不放弃；登录过期 → 每次重连 401，画布反复提示重连，直到用户去登录页。

### 场景 D：服务关停

组合根 `shutdown()`：`server.close()`（停听）→ `terminal.closeAll()`（杀全部 PTY、`ws.terminate()`）→ `server.closeAllConnections()` → `nestApp.close()`（触发 `onApplicationShutdown`，其中 `TerminalServer` 再 `closeAll()` 一次，幂等）。顺序理由见不变量最后一条；5 秒强退兜底覆盖整条链。

## 6. 非功能性设计

**性能与容量**：一个终端会话 = 一个 node 进程（终端程序）+ 一个 PTY + 一条 ws；输出零处理直传；尺寸帧只在画布变化时发。

**一致性与并发**：`sessions` 的增删都在单进程事件循环里，没有锁；同一浏览器刷快了会出现旧进程尚未退出、新进程已启动的短暂重叠——旧进程随旧 ws 关闭被杀，没有泄漏。

**可用性与降级**：终端程序找不到（`LANGVIS_CLI_PATH` 不存在或没构建）→ 升级后一行红字提示 + 约定码关闭，浏览器显示「terminal program not found」与 reload 按钮，不再重连；服务端日志一条 error。

**安全**：鉴权在 upgrade；注入 cookie 不落盘；工作目录在 `/tmp`；终端程序的审批档位仍由会话配置决定——网页登录即可用全部能力是产品决策（spec §2）。

**兼容**：无存量问题。

## 7. 可观测性与运维

- **日志**：`Terminal ws ready`（启动）、`PTY session started (pid)`、`PTY exited (code)`、`Failed to prepare CLI cwd`（error）。
- **指标与告警**：没有；活跃会话数可从 `sessions.size` 读但未暴露。
- **开关与配置**：三个环境变量见 §3，`.env.example` 里有注释样例。
- **运维**：终端程序是 fork 仓的构建产物——fork 改了 core-shell 必须 `make build && make bundle`，服务器上 `make deploy` 只拉本仓；两个仓的部署是分开的。服务器 `.env` 设了 `LANGVIS_CLI_CWD`（固定工作区），所以线上的终端重启后仍落在同一条会话链上；本地开发不设，每次 `make dev` 换新目录。
- **反向代理必须透传**（外部约定，部署时核对）：`Upgrade` / `Connection: upgrade` 头（否则 WebSocket 握手不成功）、`X-Forwarded-Proto`（服务端据此拼终端程序访问服务端的基址——https 下漏了它，注入的 Secure cookie 按 http 存不进去，终端程序 401）；SSE 另需关缓冲（`X-Accel-Buffering: no`，见可观测性部署笔记）。nginx 的最小片段：

  ```nginx
  location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
  }
  ```

## 8. 测试范围

- **必须覆盖**：

| 场景 / 规则                                                    | 测试                                            |
| -------------------------------------------------------------- | ----------------------------------------------- |
| 未认证 upgrade 401 且不 spawn                                  | `tests/server/terminal/terminal.server.test.ts` |
| 终端程序缺失 → 红字提示 + 约定关闭码且不 spawn                 | `tests/server/terminal/terminal.server.test.ts` |
| cwd：缺省临时目录与 `LANGVIS_CLI_CWD` 覆盖                     | `tests/server/terminal/terminal.server.test.ts` |
| 认证通过后 spawn 并注入 env；输入直传；resize 控制帧；断开即杀 | `tests/server/terminal/terminal.server.test.ts` |
| PTY 输出回传与退出关 ws                                        | `tests/server/terminal/terminal.server.test.ts` |

改注入 env、cwd 策略、控制帧格式的任何一条都要先改这里。

- **不测与原因**：浏览器画布（xterm 与重连逻辑是薄 UI，手验）；关停顺序（需要真进程，靠 `timeout 10 make dev` 与部署时的关停日志观察）。

## 9. 风险与待确认

- **R1 注入 cookie 在子进程环境变量里明文**：`/proc/<pid>/environ` 同用户可读；单用户部署接受，多用户前要换（决策 5）。
- **R2 临时目录不清理**：每次本地 `make dev` 新建一个 `/tmp/langvis-workspace/ws_*`，随系统重启消失；长期运行的机器会累积。与文件区的清理作业（见 [文件存储](../file/tech.md) §9）同一个作业一并处理——待办。

| 问题               | 影响                     | 负责人   | 状态               |
| ------------------ | ------------------------ | -------- | ------------------ |
| 临时目录清理（R2） | 长期运行机器累积临时目录 | EverSeen | 待办（随清理作业） |
