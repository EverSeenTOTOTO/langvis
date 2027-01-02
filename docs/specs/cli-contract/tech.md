# 终端契约测试 · 技术方案

> 负责人：EverSeen　更新：2026-12-27
> 对应需求：[spec.md](spec.md)
> 分层：只写 `tech.md`——本功能不新增对外契约（消费的是[可观测性](../observability/tech.api.md)已有的读接口），也不改客户端代码（它只被测）

## 1. 概览

一个独立的 workspace 包，跑在 fork 仓（`langvis-cli`）里，对终端程序完全黑盒：`node-pty` 起构建产物、把伪终端的输出字节喂给 `@xterm/headless` 得到屏幕模型、往伪终端写按键模拟输入。断言时同时取屏幕状态与服务端真相，分歧即失败。

四块组成，全部新建：

- **驱动** `drive.ts` —— 起进程、写输入、把字节流灌进屏幕模型、按固定间隔采样
- **屏幕** `screen.ts` —— 从无头终端的缓冲区读行文本与光标，做帧间差分
- **假服务端** `fake-server.ts` —— 一个本地 HTTP 服务，按脚本吐 SSE 帧；`generate-frames.ts` 按种子生成脚本
- **断言** `assert.ts` / `truth.ts` / `report.ts` —— 不变量、配对比较、覆盖率与报告

```mermaid
flowchart LR
    subgraph pkg["packages/cli-contract（新建）"]
        SC["scenarios/*.test.ts"] --> DR[drive.ts]
        DR --> PT[node-pty]
        DR --> XT["@xterm/headless"]
        XT --> SCR[screen.ts]
        DR --> FS[fake-server.ts]
        GEN[generate-frames.ts] --> FS
        SCR --> AS[assert.ts]
        FS --> AS
        DR --> TR[truth.ts]
        TR --> AS
        AS --> RP[report.ts]
    end
    PT --> CLI["bundle/gemini.js"]
    CLI -. "HTTP + SSE" .-> FS
    TR -. "GET /api/observability/*" .-> API["langvis 服务端"]
```

**不变量**

- 用例之间不留痕：进程退出、临时目录删除、登录态不跨用例共享。上一条留下的任何状态都会让下一条的断言失真。
- 屏幕判定只看渲染结果（缓冲区的行与光标），不看字节流。字节数与「屏幕变了」不等价——重绘同样的内容、移动光标都会产生字节。
- 假跑的真相只有「我们发出去的帧流」，真跑的真相只有「运行记录」。两者不混：假跑不查接口，真跑不读帧脚本。
- 转移清单（`transitions.ts`）与场景声明的覆盖必须逐条对得上，差一条就让报告失败。
- 等待一律轮询到条件成立或超时，代码里不出现固定 `sleep`。

## 2. 决策与取舍

### 决策 1：屏幕模型用进程内的无头终端，不用外部终端复用器

- **备选**：tmux 控制模式（`tmux -C` 起会话、`send-keys` 输入、`capture-pane -p` 取屏）。
- **为什么选它**：全在进程内，断言能精确到行列与光标；不起额外进程；能直接进 vitest。tmux 的代价是每个用例多一个进程、断言只能到文本行、长行会被它自己折叠，而且「屏幕静止」要靠自己 diff 文本，拿不到光标。
- **何时重新考虑**：无头渲染与真实终端出现行为分歧（换行、宽字符、滚动区）且影响判定时——那时改用 tmux 换保真度。

### 决策 2：屏幕变化靠定时采样缓冲区，不靠事件

- **事实**：`@xterm/headless` 5.5 不提供 `onRender`，也不提供 `onWriteParsed`；可用的事件只有 `onData`、`onResize`、`onScroll`、`onLineFeed`、`onBell`、`onTitleChange`。
- **备选**：订阅 `onLineFeed` 近似「有新内容」；或统计伪终端的字节流量。
- **为什么选它**：两个备选都答不了「屏幕变了没有」——`onLineFeed` 漏掉原地重绘，字节数把光标移动也算成变化。定时读缓冲区是唯一能拿到「此刻屏幕是什么」的途径。
- **何时重新考虑**：换了一个能发渲染事件的终端模型。

### 决策 3：假跑的真相就是发出去的帧流

- **备选**：假跑也起一套假的读接口，让断言路径在两层完全一致。
- **为什么选它**：帧是我们发的、发送时刻是我们记的，绕一圈造一个假接口只多一份会漂的东西。真跑才打 `/api/observability/runs/:runId`。两层的断言逻辑相同，只是「真相」的来源不同。
- **何时重新考虑**：假跑需要验证「读接口本身对不对」时。

### 决策 4：新 workspace 包，不改上游任何文件

- **备选**：放进 `packages/cli/src/` 下；或扩 `packages/test-utils`。
- **为什么选它**：那两处是上游的地盘——`packages/test-utils` 是 Google 的文件系统 helper 包。每加一个文件，下一轮上游迁移就多一处冲突。独立包从构造上零合并面：它只 import 构建产物，不 import CLI 内部任何模块。
- **何时重新考虑**：上游把测试工具抽成了稳定的扩展点。

### 决策 5：转移清单是数据，覆盖率由机器算

- **做法**：`transitions.ts` 把 spec §5.4 的二十条转移列成带 id 的数组；每个场景文件声明它覆盖的转移 id；`report.ts` 比对声明与清单，缺的逐条列进报告并让整轮失败。
- **备选**：清单写在文档里，靠人核对。
- **为什么选它**：spec §5.4 要求「没有对应用例的转移算未覆盖，不许出现"应该都测了"」。靠人数必然漂，漂了还看不出来。
- **何时重新考虑**：不需要。

### 决策 6：事件类型的清单放在协议旁边，用编译期双向检查钉住

- **做法**：`packages/core-shell/src/langvis/types.ts` 增一个导出的常量数组 `RUN_EVENT_TYPES`，紧挨着 `RunEvent` 联合（联合在那边，清单要挨着它才叫「旁边」）；再用一行类型级的双向 exhaustive 检查保证数组与联合一致——协议加一种事件而忘了加进数组，编译就红。经 `core-shell/src/index.ts` 导出给本包。
- **这条检查的第一次战果**：写清单时凭记忆列了十一个成员，编译立刻红——实际十五个，漏了 `audio`、`loop_usage`、`context_compacted`、`upstream_retry`。这正是手写清单必漂的实证。
- **备选**：在新包里手写一份语法；或引 schema 库当真相源。
- **为什么选它**：手写的第二份必漂。引库要加依赖，而这里需要的只是「一份运行时清单 + 编译期对齐」，一行类型检查就够。
- **何时重新考虑**：协议复杂到需要校验负载结构（不只是类型判别）时。

### 决策 7：本包不加载上游的 `test-setup.ts`

- **事实**：`packages/cli/test-setup.ts` 全局 mock 了 `ink-spinner`，理由写在它的注释里——「避免非确定性的快照抖动」。而 spinner 正是本功能要观察的对象。
- **备选**：复用上游的 setup，再单独 unmock。
- **为什么选它**：unmock 是跟全局副作用搏斗，赢一次不代表下次还赢。自己的 `vitest.config.ts` 不引那个 setup，从根上没有这个 mock。
- **何时重新考虑**：不需要。

## 3. 代码地图

全部新建，位于 fork 仓 `packages/cli-contract/`。

| 位置                     | 职责                                                                                                       |
| ------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `package.json`           | 包名 `@langvis/cli-contract`；依赖 `@lydell/node-pty`、`@xterm/headless`；**不定义 `test` 脚本**（见约定） |
| `vitest.config.ts`       | 独立配置；`setupFiles` 留空，不引上游的 `test-setup.ts`                                                    |
| `src/drive.ts`           | `spawn()` 起进程并返回驱动句柄：`type()`、`resize()`、`sample()`、`dispose()`                              |
| `src/screen.ts`          | 从缓冲区取行文本与光标；`hash()` 逐行哈希；`diff()` 帧间差分；`isQuiescent()` 静止判定                     |
| `src/fake-server.ts`     | 本地 HTTP 服务：登录与绑定会话走固定应答，事件流按脚本吐 SSE 帧，记录每帧的发送时刻                        |
| `src/generate-frames.ts` | 由种子生成帧脚本；分布见 §4 场景 B                                                                         |
| `src/frames.ts`          | 帧与事件的构造器（`sse()`、`runEvents()`、`job()` 等）；类型从 `types.ts` 导入，不复制                     |
| `src/truth.ts`           | 真跑时取服务端真相：`getRun(runId)`、`waitForTerminal(runId)`，打 `/api/observability/runs/:runId`         |
| `src/assert.ts`          | 不变量与配对断言；`waitFor(predicate, deadline)` 是唯一的等待原语                                          |
| `src/transitions.ts`     | 二十条转移的清单，每条一个 id                                                                              |
| `src/report.ts`          | 覆盖比对、失败归集、报告输出                                                                               |
| `scenarios/*.test.ts`    | 场景用例，每个文件声明覆盖的转移 id                                                                        |
| `Makefile`（改）         | 增加 `test-tui` 目标                                                                                       |

**约定**

- **不定义 `test` 脚本。** fork 的根脚本是 `npm run test --workspaces --if-present`——新包一旦有 `test` 就会被捞进常规套件，正违反 spec §5.8「不进常规测试套件」。脚本名用 `test:tui`，由 `make test-tui` 调。
- **场景文件必须声明覆盖的转移 id**，漏声明等于未覆盖。
- **伪终端尺寸固定**（列 × 行写死在 `drive.ts` 的常量里），所有用例同尺寸——尺寸不同，换行就不同，断言会漂。
- **真跑的登录与真人同一条路**：环境变量给 `LANGVIS_EMAIL` / `LANGVIS_PASSWORD`，终端自己登录并写 `~/.langvis/cookies.json`；`truth.ts` 读那个 cookie 罐打读接口，不自己造会话。假跑不需要登录——假服务端对 `get-session` 直接回一个用户。
- **每条用例的收尾在 `finally` 里**：进程 kill、临时目录删除。断言失败也必须收干净。
- **改了桥接必须 `make bundle`，否则本套件跑的是旧产物。** 场景起的是 `bundle/gemini.js`，不是源码——改完 `packages/core-shell` 只重建它的 dist 不够，esbuild 打的 bundle 是另一层。实测：改完桥接只跑 `npm run build -w packages/core-shell`，用例照旧红，白查了一轮。
- **加 workspace 必须跑一遍 `make deploy`，不能只跑 `make bundle`。** `scripts/build.js` 用 `npm query .workspace` 枚举**全部** workspace 并在各自里跑 `build`，新包没有这个脚本就会在服务器上炸（`Missing script: "build"`）——而 `make bundle` 根本不走这条路。本包的 `build` 是 `tsc --noEmit`：没有产物要构建，但参与构建等于参与类型检查。
- **凭据只走环境变量，不落文件。** 真跑场景要 `LANGVIS_SERVER_URL` / `LANGVIS_EMAIL` / `LANGVIS_PASSWORD`，缺任一则 `skipIf` 整条跳过；套件里任何一个文件都不许出现它们的值。

## 4. 核心流程

投影的业务状态机见 spec §5.4，这里不重复。下面三个场景覆盖三层运行方式。

### 场景 A：一条场景用例（假跑）

触发：跑 `scenarios/` 下任一文件。对应 spec §5.1–§5.3。

```mermaid
sequenceDiagram
    autonumber
    participant T as scenarios/*.test.ts
    participant F as fake-server.ts
    participant D as drive.ts
    participant P as node-pty
    participant C as bundle/gemini.js
    participant X as @xterm/headless
    participant A as assert.ts

    T->>F: listen(0) 并登记帧脚本
    T->>D: spawn({cwd, env})
    D->>P: spawn(node, bundle/gemini.js)
    P->>C: 启动
    C->>F: 确认登录态 / 绑定会话 / 挂事件流
    F-->>C: 固定应答
    T->>D: type("what time is it") 与 回车
    D->>P: 写入按键
    P->>C: 收到输入
    C->>F: startChat
    F-->>C: SSE 帧（按脚本，记下发送时刻）
    C->>P: 重绘
    P-->>D: 输出字节
    D->>X: write(字节)
    loop 每 100ms 直到终态后静止
        D->>X: 读 buffer.active
        X-->>D: 行文本 与 光标
    end
    D->>A: 屏幕快照序列 与 帧发送时刻
    A->>A: 逐条不变量
    A-->>T: 通过 或 失败（含两边状态与时间差）
    T->>D: dispose()
    D->>P: kill
```

**要点**：采样从进程启动就开始，不是从发消息才开始——启动阶段的渲染（历史回放、模型清单加载）同样在契约范围内。帧发送时刻由假服务端记，屏幕快照由驱动记，两边各带时间戳，报告里直接算差值。

**异常**：假服务端没收到 `startChat`（说明输入没进去）→ 判定为驱动失败而不是渲染失败，报告标明「输入未送达」。伪终端提前退出 → 记退出码与最后 N 屏，判定失败。

### 场景 B：生成序列回放

触发：跑广度层。对应 spec §5.5。

```mermaid
sequenceDiagram
    autonumber
    participant G as generate-frames.ts
    participant F as fake-server.ts
    participant C as bundle/gemini.js
    participant S as screen.ts
    participant A as assert.ts

    G->>G: 由种子生成帧序列
    G->>F: 装载脚本
    F-->>C: 按序发帧，每帧之后停一个采样周期
    C->>C: 重绘
    C-->>S: 输出字节经 drive.ts 灌入
    S->>A: 每帧后取一次屏幕
    A->>A: 检查全部不变量
    alt 某条不变量破了
        A-->>G: 失败 + 种子 + 事件序号
    else 序列跑完
        A->>A: 终态后等静止
        A-->>G: 通过
    end
```

**要点**：不变量在**每个事件之后**检查，不是只在结尾——中间破过又自愈的，结尾看不出来。序列的分布：正常流占多数，其余配额给乱序、重复、完成与取消交错、半截内容后断线、超长行与宽字符、连续压缩。**每条序列的长度与配额由种子决定，种子进报告。**

**异常**：生成器产出协议不允许的序列 → 是生成器的缺陷，不是被测的缺陷；生成器自身要有测试（§6）。

### 场景 C：真跑与配对断言

触发：跑真跑层。对应 spec §5.3 的配对断言。

```mermaid
sequenceDiagram
    autonumber
    participant T as scenarios/real-*.test.ts
    participant D as drive.ts
    participant C as bundle/gemini.js
    participant S as langvis 服务端
    participant TR as truth.ts
    participant A as assert.ts

    T->>D: spawn({env 含登录态})
    T->>D: type(任务)
    C->>S: startChat
    S-->>C: jobId
    C->>TR: jobId 由屏幕上的状态行取得
    TR->>S: GET /api/observability/runs/:runId
    S-->>TR: 运行记录（状态 步数 工具调用 终态）
    loop 直到两边都到终态
        D->>A: 屏幕快照
        TR->>A: 运行记录
        A->>A: 配对断言
    end
    A->>S: GET /api/observability/runs/:runId 取最终记录
    S-->>A: 完整记录
    A-->>T: 一致 或 分歧（含两边时刻与差值）
```

**要点**：`runId` 的取法是从屏幕上读——状态行会显示当前会话与运行信息，这正是「像人一样」的取法；取不到本身就是一条失败（人也会不知道自己在哪一轮）。轮询运行记录有上限，超时按分歧处理，不猜。

**异常**：服务端不可达 → 整层跳过并在报告里标明「真跑未执行」，不让它变成一堆假失败。运行记录里没有对应的 run → 记为分歧（服务端没记上，也是缺陷）。

## 5. 非功能性设计

逐条回应 spec §6。

**速度**：采样间隔 100ms、场景与生成两层不接真服务端，单条用例的耗时取决于帧脚本长度而不是模型响应。目标十分钟内跑完，靠的是不等待真实模型。

**成本**：假跑零模型调用；真跑的用量等于被跑的那几个真实任务，事前可估。

**稳定（偶发失败零容忍）**：三条措施——所有等待都是 `waitFor(条件, 期限)`；断言只依赖渲染结果与帧发送时刻，不依赖中间态的精确字样；伪终端尺寸固定。出现偶发失败**修根因，不加 retry**（spec §2 取舍）。

**可诊断**：失败报告包含断言名、屏幕最终 N 屏、服务端状态、两边时刻与差值、以及复现命令（场景名或种子）。

**不留痕**：每条用例在 `finally` 里 kill 进程、删临时 cwd；登录态用环境变量注入，不落盘到用户目录。

## 6. 测试范围

本功能自己是代码，也要被测。

**必须覆盖**

- `screen.ts` 的静止判定与差分：给定一段已知的字节序列（含原地重绘、光标移动、滚动），断言静止/变化的判定正确。这是所有断言的地基，它错了全错。
- `generate-frames.ts` 只产出协议允许的序列：用 `agent-protocol.ts` 导出的类型清单逐条校验。
- `report.ts` 的覆盖比对：清单里少一条被声明的转移，报告必须失败。
- spec §5.4 的每条转移至少一条场景用例（由 `report.ts` 机器校验，不靠人数）。
- spec §5.3 的每条不变量至少有一条「人为破坏它、套件必须失败」的反向用例——否则不变量写错了也没人知道。

**不测与原因**

- 无头渲染与真实终端的一致性：需要真终端与人工比对，无法自动化。差异出现时按 §7 决策 1 的「何时重新考虑」处理。
- 上游 Ink 组件的渲染正确性：那是上游的事，本功能只断言「契约兑现了没有」。

## 7. 上线准备

| 事项                              | 负责人   | 完成标准                                                                                                                                                                                                                     |
| --------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **fork 自己的测试跑绿**           | EverSeen | `npm test` 退出码 0。当前 `packages/cli` 有 45 个用例失败，绝大多数是补丁没跟着改断言（换品牌后仍断言 `Gemini CLI`、设置项裁剪后快照未更新、收缩时删了模块没删测试）——**不修绿，新套件会成为仓里唯一的绿门，然后被一起忽略** |
| `@lydell/node-pty` 在开发机装得上 | EverSeen | `npm install` 后能起一个 `echo` 进程并读到输出                                                                                                                                                                               |
| fork 的构建产物就绪               | EverSeen | `make bundle` 产出 `bundle/gemini.js`                                                                                                                                                                                        |
| 真跑用的 langvis 可达             | EverSeen | `/api/health` 回 200；`~/.langvis/cookies.json` 在跑完一次真跑后存在且能通过鉴权                                                                                                                                             |
| 采样与超时阈值定稿                | EverSeen | §8 待确认表关闭                                                                                                                                                                                                              |

修那 45 个时**不要用 `vitest -u` 一把梭**：那会把当前输出一律祝福成正确，包括真回归。按原因分组改——换品牌的改字面量、裁剪掉的删用例、渲染改动逐个看新快照对不对。其中 `gemini_cleanup.test.tsx` 报 `process.exit unexpectedly called with "42"`，与线上出现过的退出码 42 吻合，**先按真 bug 查，不要当测试过期处理**。

## 8. 风险与待确认

- **技术风险**：`node-pty` 是原生模块，换机器或换 Node 大版本可能装不上——装不上整包不可用，没有降级路径。
- **技术风险**：无头终端与真实终端在换行、宽字符、滚动区上可能有差异，导致「测试里过、真人看着不对」。这类差异按 §2 决策 1 处理。
- **技术风险**：上游迁移改了 TUI 的结构，场景断言要跟着改。这是设计意图（断言的就是契约），但要认这份维护成本。
- **依赖他人**：`agent-protocol.ts` 要加一个导出（§2 决策 6），那是桥接的文件，改动要走桥接自己的评审。

| 问题                                             | 影响                 | 负责人   | 状态                   |
| ------------------------------------------------ | -------------------- | -------- | ---------------------- |
| 采样间隔、静止判定窗口、终态后静止时限的具体数字 | 太紧误报、太松漏报   | EverSeen | 待定                   |
| 真跑的规模取几个场景                             | 每轮自检的用量与时长 | EverSeen | 待定（spec §9 同一条） |
| 网页端是否纳入                                   | 要不要引入浏览器驱动 | EverSeen | 待定（spec §9 同一条） |
