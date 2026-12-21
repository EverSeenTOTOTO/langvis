# 终端与桥接 · 技术方案

> 负责人：EverSeen　更新：2026-12-22
> 对应需求：[spec.md](spec.md)
> 分层：接口契约 → [tech.api.md](tech.api.md)（终端发出的请求）。桥接**消费**的契约就是本仓 [作业](../jobs/tech.api.md)、[会话](../conversation/tech.api.md)、[人机协同](../hitl/tech.api.md)、[文件存储](../file/tech.api.md) 的接口，本文只写**入站**（事件流怎么读、怎么翻）。不设前端方案文件：终端的界面就是 §7 的内容。
> 代码在 fork 仓 `~/repos/langvis-cli`（下文 `packages/cli/src/` 省略为 `cli/`，`packages/core-shell/src/` 省略为 `core-shell/`）。

## 1. 概览

终端程序是 gemini-cli 0.61 的 fork，分三个包：`cli` 是上游的终端界面、命令、配置（2026-12-21 收缩后 662 文件 16.7 万行，含测试）；`core-shell` 以 `@google/gemini-cli-core` 的名字被 `cli` 依赖，收缩后只剩 116 文件 2.2 万行——上游 core 里需要联网或本地执行的部分（模型客户端、Google 认证、计费、MCP 客户端、遥测云端、策略引擎、沙箱、本地 shell、agents 加载器）全部删除，留下的是 `cli` 仍在消费的类型、纯函数与 `@file` 读取，加上我们的桥（`core-shell/langvis/`，约两千行）；`core` 只剩生成脚本写出的版本号。fork 点 2026-09-12；对上游的每一处改动都落在 §3.3 的 patch 面表里，升级按 §10 的流程合。

桥接由四个部件组成：`client.ts` 是 HTTP 客户端（带 cookie 的 fetch + 请求封装 + 会话、消息、作业、表单、模型、技能各一个方法）；`sse.ts` 是单会话的 SSE 长连读取器（fetch 流 + 手工分帧 + 指数重连）；`agent-protocol.ts` 是翻译层——`LangvisSession` 持有一条 SSE、把服务端帧翻成终端的 `AgentEvent`、维护续传游标与重画，`LegacyAgentProtocol` 是终端界面消费的协议壳（全期单例，全部委托会话）；`types.ts` / `messages.ts` / `models.ts` / `audio.ts` 分别是契约类型镜像、消息快照 → 终端历史的纯函数、模型与技能预热、语音播放。终端对 langvis 的全部认识都在这个目录里，界面层（`packages/cli`）只经 `@google/gemini-cli-core` 的出口拿到它们。

```mermaid
flowchart TB
    subgraph upstream[上游 gemini-cli · 几乎原样]
        UI[cli/ui<br/>Ink TUI · 命令 · hooks]
        CORE[core-shell 拷贝件<br/>渲染/输入/配置/工具类型]
    end
    subgraph ours[langvis 自己的]
        BRIDGE[core-shell/langvis<br/>client · sse · agent-protocol]
        PATCH[cli 的 patch 面<br/>清单见 §3.3]
    end
    UI -- "AgentEvent（含 custom kinds）" --> BRIDGE
    PATCH --> UI
    BRIDGE -- "HTTP / SSE（cookie）" --> SRV[langvis 服务端]
    JAR[(~/.langvis/cookies.json<br/>或 env 注入)] --> BRIDGE
```

**不变量**

- 终端不本地跑模型、不本地执行工具、不本地审批：一切经桥接到服务端；上游的本地客户端在壳里是空实现（`geminiClient` 惰性 no-op）。
- 界面层只经 `AgentEvent` 看到服务端：每种服务端帧要么翻成上游事件、要么翻成 `custom` 事件（`kind` 区分），`agent-protocol.ts` 是唯一的翻译点；不借上游事件的语义表达别的东西（上下文用量走 `custom: loop_usage`，不借上游的 `usage`）。
- 任何终态事件（`final` / `cancelled` / `error` / `interrupted`）之后界面必须收到 `agent_end`，且 `agent_end` 在错误标记之前——否则界面的流状态吊死在思考中，或错误排在半截文本上面。
- 续传游标 = 最近一条已下发事件的 `{jobId, seq}`；终态送达即作废；重连时回传，服务端从其后补发。
- 一个终端进程同一时刻只有一个会话绑定与一个 `LangvisSession`；换绑定 = 旧会话 dispose、订阅回调迁移到新会话。
- 所有请求与流都带同一份 cookie：本地手跑从 `~/.langvis/cookies.json` 装 jar 并在每次请求后回写；宿主注入（`LANGVIS_SESSION_COOKIE`）优先且永不落盘。
- 翻译层对服务端负载一律宽进严出：`unknown` 进来，逐字段守卫后才成为类型；形状不对就跳过该条，不抛。
- 启动顺序固定：登录确认 → 按目录绑定会话 → 预热模型与技能（必须 await）→ 上游 `initializeApp` → 渲染；预取未完成界面不启动。
- 上游 Google 认证链整条已删（2b）：没有认证状态机、没有认证 / 隐私 / 封禁对话框，`DialogManager` 没有认证分支；登录只由 `initializeLangvis` 把关（不通过即退出），界面挂载时必然已登录。`security.auth.selectedType` 仍在设置 schema 里，启动不再写它，剩下的读者（Cloud Shell 环境变量、`ModelDialog` 的 gemini-3.1 开关）都是走不到的。
- 对上游的每一处改动都要能从 §3.3 的 patch 面表里找到——升级上游时按表核对。

## 2. 决策与取舍

### 决策 1：fork gemini-cli，而不是自研终端

- **备选**：自研 Ink 终端（2026-07-30 曾做过 CLI/TUI 本体）；pi 式的极简 TUI；继续维护网页聊天页。
- **为什么选它**：上游的渲染（Markdown、diff、工具卡、子 agent 卡）、输入框（vim 模式、粘贴、历史）、命令框架、语音输入、主题都在持续演进，自研等于长期追赶；fork 让对话界面的维护只剩"接缝 + 少量 patch"。代价：收缩后仍有约 19 万行上游代码（含测试）的同步成本与理解成本——用"只写接缝、其余当依赖"控制（§3.3 的 patch 面表就是我们对上游的全部认识）。
- **何时重新考虑**：上游架构大变（core 拆包、渲染层重写）导致 patch 面无法维护。

### 决策 2：core-shell 拷贝上游 core 并顶替它，而不是原地改

- **备选**：fork 后直接改 `packages/core`；只提供一个别名包把桥挂上去。
- **为什么选它**：`cli` 的 `package.json` 把 `@google/gemini-cli-core` 指向 `file:../core-shell`；拷贝件与上游 core 的 diff 就是"我们在核心里改了什么"的清单，升级时逐条合。上游需要联网的部分改成惰性空实现（`geminiClient` 可空 → 方法级 no-op，registry 惰性 no-op）而不是删——`cli` 的类型面要全满足，tsc 才能双绿。
- **何时重新考虑**：已到（2026-12-21）——第一批死代码删完，`core-shell` 只剩被 `cli` 引用的模块，不再是"拷贝件"而是"我们的 core"；此后对上游 core 不再做 diff 合并，只在 §10 分流清单里挑 `cli` 侧的修复，core 侧的改动按需手动搬。

### 决策 3：直读 SSE（fetch 流 + 手工分帧），不用 EventSource 或 SDK

- **备选**：Node 的 `EventSource`（Node 22 没有）；`@microsoft/fetch-event-source` 之类的库；复用主仓 web 侧的 SSE 客户端。
- **为什么选它**：流必须带 cookie 且要拿到 body stream 去读，浏览器式 EventSource 做不到；分帧逻辑只有几十行（`\n\n` 分帧、`data:` 行、心跳注释忽略），移植自主仓 web 侧的实现，多一个依赖不值得。SSE 只依赖一个"带会话 cookie 的裸 fetch"接口（`LangvisAuthFetcher`），测试可以注入假实现逐帧驱动。
- **何时重新考虑**：服务端从 SSE 换成 WebSocket（那时 `sse.ts` 换实现，`LangvisSession` 不动）。

### 决策 4：翻译成上游的 AgentEvent，不改终端界面的事件模型

- **备选**：改 `packages/cli` 的 `useGeminiStream` 直接消费 langvis 帧。
- **为什么选它**：终端的渲染、历史、确认框、子 agent 展示全部建立在 `AgentEvent` 上，改消费面等于重写界面；翻译层把差异吃掉，界面层只在 `useAgentStream` 里加了几处 `custom` 分支。langvis 独有的语义一律走 `custom`（`kind` 区分：job / queued / resync / audio / loop_usage / conversation_usage / upstream_retry / context_compacted）；子 agent 进度借 `tool_update` 的 `subagentProgress` 负载（上游的子 agent 展示组件现成，虚拟调用 `父调用#子run`）。
- **何时重新考虑**：界面需要的服务端语义多到翻译表比界面还长（那时该给上游提一个 `langvis` provider）。

### 决策 5：会话单例 + 订阅迁移

- **备选**：每次绑定新建协议对象并让界面重新订阅。
- **为什么选它**：`AppContainer` 只在 mount 时 `new LegacyAgentProtocol()` 并 `subscribe` 一次，协议对象是界面全期单例；换会话（`/clear`、`/resume`）时若直接 dispose，新会话零听众，事件全部静默丢失——所以 `setLangvisConversation` 先把订阅回调从旧会话摘下来，交给新会话继承。
- **何时重新考虑**：界面层改成按会话订阅（那是上游的事）。

### 决策 6：游标续传 + 快照重画，不做本地事件缓存

- **备选**：把所有事件攒在本地，断线后本地补；只靠重画不续传。
- **为什么选它**：服务端的作业流是可续传的（`sinceJob/sinceSeq`），续传只补增量，比重画便宜且不打扰正在看的内容；游标失效时才退到重画——重画期间到达的在途帧压后，保证快照先于回放落到界面。本地只保留本次进程的事件轨迹（`trajectory`）供界面读取，不当真相源。
- **何时重新考虑**：服务端不再提供游标续传。

### 决策 7：空闲回收后转轮询

- **备选**：忽略 `idle_close` 继续重连（服务端会再次回收，形成抖动）；永久轮询。
- **为什么选它**：服务端在空闲时会回收长连（见 [作业](../jobs/tech.md)），重连只会被再回收；转 20 秒一次的"有没有在途作业"查询，有作业或用户要发消息时再挂流，空闲时两端都没有长连接。
- **何时重新考虑**：服务端改为推送唤醒（如 WebSocket 复用）。

### 决策 8：请求层宽进严出，失败一律抛带状态的错误

- **备选**：返回 `{ data, error }` 形状；静默吞错。
- **为什么选它**：调用方是终端，错误最终要显示给人；`request()` 统一 30 秒超时、401 → `LangvisNotLoggedInError`、其他非 2xx → 带状态码与正文片段的 `Error`；响应按 `unknown` 进来，逐字段守卫（`asRecord` / `isJobStatus`）后才成为类型——服务端形状漂移时跳过该条而不是崩终端。
- **何时重新考虑**：不需要。

### 决策 9：登录态两态——本地文件 jar 与宿主注入，注入优先且不落盘

- **备选**：只有文件 jar（托管场景让终端在伪终端里再登一次）；只有注入（本地手跑没法保存登录）。
- **为什么选它**：两种运行形态对登录态的要求相反：本地手跑要跨进程保存，托管要"用浏览器的会话、不留在服务器磁盘上"。`ensureFetch()` 先看 `LANGVIS_SESSION_COOKIE`——命中就建内存 jar 并标记 `fromEnvCookie`，`persistCookies()` 见标记直接返回；否则从 `~/.langvis/cookies.json` 反序列化 tough-cookie jar，每次请求后回写。代价：两条路径要分别测，注入路径的 cookie 以明文进子进程环境变量。
- **何时重新考虑**：服务端改用短期令牌替换 cookie（那时两态合成一态）。

### 决策 10：审批档位落会话配置，终端只是入口

- **备选**：终端本地设置审批档位并据此在本地拦截工具调用（上游的做法）。
- **为什么选它**：工具在服务端执行，审批只能在服务端执行门（`AuthorizationProvider`）强制；终端的 Shift+Tab 只是把 `approval.mode` PUT 进会话配置。上游的本地工具确认框（`ToolConfirmationQueue`）因此不可达——待随第一批删除。
- **何时重新考虑**：不需要。

### 决策 11：会话按目录绑定、启动即绑定

- **备选**：启动先弹会话选择器；会话与目录无关。
- **为什么选它**：终端天然有"当前目录"，与 langvis 的 workspace 概念对齐；按目录找回最新会话让"回到同一个项目继续聊"零操作。代价：同一目录永远接同一条会话链，换会话要 `/resume` 或 `/clear`。
- **何时重新考虑**：一个目录要同时维护多条会话成为常态。

### 决策 12：本地首次登录靠环境变量，不做登录框

- **备选**：`/login` 交互式命令；启动时的登录表单。
- **为什么选它**：2026-12-20 拍板维持现状——`LANGVIS_EMAIL`/`LANGVIS_PASSWORD` 在首次启动时换 cookie 写入 `~/.langvis/cookies.json`，之后不再需要；托管场景由服务端注入。`/login` 列待办。
- **何时重新考虑**：多台机器频繁上手时。

### 决策 13：上游的 Google 生态整体退场

- **备选**：保留入口但不配置；只删 UI 不删核心。
- **为什么选它**：Google 登录、Gemini 直连、IDE、MCP、扩展、遥测、bug triage、cloud 隐私提示对 langvis 没有意义，留着是体积、攻击面与升级噪音。退场分批进行，剩余目标见 §3.5 存量清单；入口先摘、核心后删、深处最后。
- **何时重新考虑**：需要 MCP（接外部工具）或 IDE 集成时——那时按需加回一个，而不是保留全部。

## 3. 代码地图

### 3.1 桥接（`packages/core-shell/src/langvis/`）

| 位置                                                          | 职责                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `client.ts`                                                   | `LangvisClient`：cookie-jar fetch（`fetch-cookie` + `tough-cookie`）、`request()`、`authedFetch()`、`signIn` / `sessionUser` / `requireSession`、会话 / 消息 / 作业 / 表单 / 模型 / 技能方法；`langvisBaseUrl` / `langvisFileReadPath` / `langvisFileUrl` |
| `sse.ts`                                                      | `LangvisSSE`：`activateUrl`、连接超时 30 秒（只约束建连）、`\n\n` 分帧、`connected` → `onOpen` 一次、`idle_close` → `onIdleClose` 且停止、指数重连 5 秒 → 60 秒封顶、`stop()` 后不再重连                                                                  |
| `agent-protocol.ts`                                           | `LangvisSession`（帧翻译、游标、重画、空闲轮询、静默集、子 agent 聚合、发送 / 取消 / 表单回复）、`LegacyAgentProtocol`（界面壳）、`setLangvisConversation` 等模块级绑定、`rpcStatusOf` 错误码映射、`inferKindFromToolName` 工具类别推断                   |
| `types.ts`                                                    | 主仓 `src/shared/types/{events,entities}.ts` 的子集镜像：`RunEvent` / `EnrichedEvent` / `StreamFrame` / `StreamCursor` / `LangvisJob` / `LangvisMessage` / `RunUsage`；`isRunUsage` 守卫                                                                  |
| `messages.ts`                                                 | 消息快照 → 终端历史项（`langvisMessagesToItems`）与恢复记录（`langvisMessagesToRecord`）；终态非完成的提示行（`langvisTurnNotice`）                                                                                                                       |
| `models.ts`                                                   | 启动预热：`/api/models` → `ModelDefinition` 集、`/api/agent/skills` → `SkillDefinition` 集；当前会话记录缓存与监听（审批档位、模型种子的读写面）                                                                                                          |
| `audio.ts`                                                    | `playLangvisAudio`：经 `/api/files/play/<filePath>` 带登录态下载到临时文件，探测系统播放器（mpv / ffplay / paplay / aplay / afplay）detached 播放                                                                                                         |
| `agent-protocol.test.ts` / `sse.test.ts` / `messages.test.ts` | 假后端 + 假 SSE 驱动的帧翻译、续传、重画、空闲轮询、表单回复；分帧与重连；快照转换                                                                                                                                                                        |

### 3.2 我们在 `cli` 侧的部分

| 位置（`packages/cli/src/`）                                                           | 职责                                                                                                                 |
| ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `core/auth.ts`                                                                        | `initializeLangvis`：登录确认（env 兜底）→ 按目录找回 / 新建会话 → 绑定 → 预热模型与技能 → 历史重放数据              |
| `gemini.tsx`                                                                          | 入口：裁掉沙箱 / worktree / acp / devtools / hooks / LiteRT / 非交互尾部；接 `initializeLangvis`；登录失败提示并退出 |
| `ui/hooks/useAgentStream.ts`                                                          | 协议消费面：订阅 `AgentEvent`、slash 命令分发、`custom` 各 kind、表单、审批档位 PUT、取消语义、终态清扫              |
| `ui/hooks/useSessionBrowser.ts`                                                       | `/resume` 的会话列表（后端按目录）与切换重放                                                                         |
| `ui/hooks/useApprovalModeIndicator.ts`                                                | Shift+Tab 三档循环（不可信目录禁 yolo）、状态行档位显示                                                              |
| `ui/commands/{retry,rewind}Command.ts`（新增）                                        | `/retry`、`/rewind`                                                                                                  |
| `ui/commands/{clear,model,skills,settings}Command.ts`                                 | `/clear` 换绑新会话；`/model` 动态模型集；`/skills` 服务端技能；`/settings` 裁剪后的设置                             |
| `ui/components/{LangvisStatusLine,TurnUsageDisplay,Spinner,RewindDialog}.tsx`（新增） | 紧凑状态行、本轮用量、切换 spinner、回退点选择                                                                       |
| `ui/components/AskUserDialog.tsx` + `ui/utils/schemaToQuestions.ts`（新增）           | 表单：schema → Question[]，提交 / 取消经协议 `send({ elicitations })`                                                |
| `utils/langvisDefaults.ts`（新增）                                                    | 终端设置 → 新会话配置种子（审批档位映射）                                                                            |
| `ui/components/messages/*`、`HistoryItemDisplay`、`ContextUsageDisplay` 等            | 渲染 patch：thinking 修复、bash 流式、edit diff、子 agent 聚合展示、用量显示                                         |

### 3.3 对上游的 patch 面（fork 点以来改过的上游文件，非测试）

| 区域（文件数）                | 改了什么                                                                                                                                                                                                                                                                                                          |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ui/components/`（20）        | 品牌（AboutBox / AppHeader / AsciiArt）；AskUserDialog 接表单；ModelDialog 动态模型集；SessionBrowser 接后端；ThinkingMessage / ToolConfirmationMessage / HistoryItemDisplay 渲染修复；Composer / InputPrompt / Notifications / UIStateContext 接状态行与 queued；FolderTrust / PermissionsModifyTrust 文案与跳过 |
| `ui/hooks/`（8）              | `useAgentStream`（主消费面）、`useGeminiStream`（裁剪本地工具执行）、`useApprovalModeIndicator`（三档）、`useComposerStatus`、`useFolderTrust`、`useRunEventNotifications`、`useSessionBrowser`、`useVoiceMode`                                                                                                   |
| `utils/`（7）                 | `sessionUtils`（会话记录 ↔ 后端）、`persistentState`、`cleanup`、`processUtils`、`terminalNotifications`、`userStartupWarnings`（去 Google 警告）、`windowTitle`                                                                                                                                                 |
| `ui/commands/`（4）           | `/clear` `/model` `/settings` `/skills`                                                                                                                                                                                                                                                                           |
| `config/`（4）                | `settings` / `settingsSchema`（删 40+ 死设置、`dynamicModelConfiguration` 恒开、`defaultApprovalMode`）、`config`、`policy`                                                                                                                                                                                       |
| `services/`（2）              | `BuiltinCommandLoader`（命令注册表）、`SkillCommandLoader`（技能来自服务端）                                                                                                                                                                                                                                      |
| `ui/` 根（2）+ 其他（4）      | `AppContainer`（`LegacyAgentProtocol` 装配、记录监听）、`interactiveCli`；`ScreenReaderAppLayout`、`state/extensions`、`utils/updateCheck`、`constants/tips`                                                                                                                                                      |
| `patches/`（2）、`core/`（1） | 代理补丁；`core/auth.ts`                                                                                                                                                                                                                                                                                          |

### 3.4 上游能力：用到的

Ink 渲染与输入（`ui/App`、`Composer`、`InputPrompt`、`layouts`）、历史与消息渲染（`messages/*`、`MarkdownRender` 系）、命令框架（`services/CommandService`、`SlashCommandResolver`、`BuiltinCommandLoader`）、设置系统（`config/settings*`）、主题（`/theme`）、vim 模式、外部编辑器（`/editor`）、`/copy`、`/shortcuts`、`/help`、`/commands`、`/quit`、语音输入（`core-shell/voice/` 的 whisper-stream 转写；Google Live 转写已删，`/voice` 只走 whisper）、`Kind` 枚举与 `AgentEvent` 类型（`core-shell/agent/types.ts`、`tools/tools.ts`）、`ModelDefinition` / `SkillDefinition` 类型（模型与技能预热）、`ConversationRecord` 类型（历史重放）、`fetch-cookie` 的 cookie 语义（桥接）。

### 3.5 上游能力：还在但不用的（第一批删除目标，2026-12-20 拍板）

状态按 2026-12-20 清理后的实际：**已删**的不再出现在表里；**待删**的标了批次（2c = core-shell 第二轮与对应的界面深处、slash 处理器）；批次与进度见本节末。

| 范围                     | 位置（cli 侧）                                                                                                                                                                                     | 位置（core-shell 侧）                                                                                                                        | 为什么不用                                | 状态               |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | ------------------ |
| Gemini 直连 / 云端       | Google 身份 / 额度 / `/about` / `/stats` 项的渲染组件、`UserIdentity`、配额 / 回退 / 认证对话框链、Cloud Shell 环境处理、`security.auth` / `billing` 设置段已删                                    | `code_assist/`、availability 引擎、fallback、`telemetry/` 云端部分、`@google/genai` 值引用、Google 错误解析、`utils/fetch`（undici）全部删除 | 模型在服务端                              | 已删（2b / 2c-5b） |
| 多 agent 定义            | agentsCommand、`views/AgentsStatus`、`AgentConfigDialog` / `NewAgentsNotification`、`@agent` 补全与提示词注入已删                                                                                  | `agents/agentLoader`、`registry`、`auth-provider` 已删（`types.ts` 只留 `SubagentProgress` 形状，桥接在用）                                  | 子 agent 由服务端的 `call_subagents` 调度 | 已删（1a / 2c-5a） |
| 本地会话检查点           | ~~`ui/commands/chatCommand.ts`~~ 已删（含 nightly 的 `/chat debug`）、`views/ChatList` 已删；`resumeCommand` 不再带检查点子命令                                                                    | —                                                                                                                                            | 历史在服务端                              | 已删（1a）         |
| 上游 bug 分析 / 工具清单 | ~~`ui/components/triage/*`、`views/ToolsList`、`messages/ExportSessionMessage`~~ 已删，`ui/types.ts` 的 `tools_list` / `agents_list` / `export_session` / `chat_list` / `extensions_list` 条目已删 | —                                                                                                                                            | 命令早已删，渲染分支不可达                | 已删（1a）         |

**清理的批次与进度（2026-12-20）**：

- **1a 入口与叶子视图（已做，fork `9c7d3bc35`）**：`/chat` `/agents` 命令、triage / ToolsList / AgentsStatus / ExportSessionMessage / ChatList 视图、`types.ts` 的死条目、`ui/noninteractive/`、`IdeIntegrationNudge` 及接线。
- **core-shell 第一轮（已做，`9eb7d6b8c`）**：`core/geminiChat.ts`（1881 行本地循环）、`baseLlmClient.ts`、`utils/retry.ts`、availability 的引擎（只留 `modelPolicy` / `modelAvailabilityService` 类型面）、`fallback/handler.ts`、`sandboxManagerFactory`。`sandbox/` 当时保留（`NoopSandboxManager` 的命令安全分类还被本地 `!` shell 用），2c-4b 随本地 shell 一起删除。`turn.ts` 只留事件类型与 `InvalidStreamError`。
- **2a 配额 / 计费 / 回退对话框链（已做，`dfe786e5d`）**：`useQuotaAndFallback`、`QuotaContext`、ProQuota / Validation / OverageMenu / EmptyWallet 四个对话框、`creditsFlowHandler`；core-shell 的 `billing/` 与 `telemetry/billingEvents`。
- **2b 认证对话框链（已做，`8a504f35f`）**：cli 侧 `ui/auth/*`、`ui/privacy/*`、`usePrivacySettings`、`AdminSettingsChangedDialog`、`LogoutConfirmationDialog`、`config/auth.ts`（`validateAuthMethod`）、`core/auth.ts` 的 `performInitialAuth`、`core/initializer.ts` 的三个认证字段、`AppContainer` 的 `useAuthCommand` 状态机（`handleAuthSelect` / `handleApiKeySubmit` / enforced-type 效应）、`ui/types.ts` 的 `AuthState` 枚举、`UIStateContext` / `UIActionsContext` 的认证字段、`ConsentRequest`（authConsent）监听与通知链、`AdminSettingsChanged` 监听、slash 处理器的 `openAuthDialog` / `openPrivacyNotice` 与 `'logout'` / `'auth'` / `'privacy'` 结果类型、`gemini.tsx` 启动时强设 `selectedType` 的占位；core-shell 侧 `code_assist/{server,setup,oauth2,codeAssist,converter}.ts`、`experiments/{experiments,client_metadata}.ts`（`Experiments` 类型挪进 `experiments/types.ts`）、`core/apiKeyCredentialStorage.ts`，`admin_controls.ts` 只留两个提示函数。bundle 12.28 → 11.63 MB。
- **2c-1 MCP 客户端链 + admin 设置 IPC 链（已做，`27f86ca0a`）**：core-shell 的 `mcp/`（OAuth 与 token 存储）、`tools/mcp-client` / `mcp-client-manager` / `mcp-tool`（名字规则挪进 `tool-names.ts`）、`prompts/`（PromptRegistry 只装 MCP 提示）、`utils/oauth-flow`、`utils/authConsent`、`code_assist/admin/mcpUtils` 与 admin 的 zod 模式，events 与 Config 里的 MCP / admin 面；cli 的 `useMcpStatus`、`McpStatus` / `GemmaStatus` 视图、`McpPromptLoader`、`deferred.ts`（无注册者）、`@` 命令的 MCP 资源读取、`ConfigInitDisplay` 的 MCP 监听、settings 的 `mcp` / `mcpServers` / `admin.mcp` 段、`setRemoteAdminSettings`、`gemini.tsx` 的 `setupAdminControlsListener`、relaunch 的 IPC。`@modelcontextprotocol/sdk` 已不在产物里。
- **2c-2 IDE 集成（已做，`29e161730`）**：core-shell 的 `ide/`（client、context store、installer、detect）、`trust.ts` 的 `'ide'` 来源、telemetry 的 `IdeConnectionEvent`、Config 的 `ideMode`、`tools.ts` 的 `ideConfirmation`；cli 的 `useIdeTrustListener`、`IdeTrustChangeDialog`、`AppContainer` 的 IdeClient 断连与 `ideContextState` 订阅、`ToolActionsContext` 的 `ideClient` / `isDiffingEnabled`、`ContextSummaryDisplay` 的打开文件计数、slash 处理器的 IDE 状态监听、`initializer` 的 IDE 分支、settings 的 `ide` 段、F4 快捷键、PermissionsModifyTrust 的"继承自 IDE"提示。
- **2c-3a hooks 子系统（已做，`eaae02e6f`）**：core-shell 的 `hooks/` 整目录、events 的 hook 事件、telemetry 的 `HookCallEvent`、Config 的 hooks 参数与 `HookSystem`；cli 的 `useHookDisplayState` / `HooksDialog` / `HookStatusDisplay` / `utils/hookSettings` + `hookUtils`（本就无消费者的死视图）、`AppContainer` 的 SessionStart / SessionEnd 触发与 `activeHooks`、`StatusRow` 的 hook 行、`clearCommand` 的会话 hook、settings 的 `hooks` / `hooksConfig` 段。Config 壳从不构造 HookSystem，这条链一直是死的。
- **2c-3b 扩展运行时（已做，`3ef2a83a3`）**：core-shell 的 `utils/extensionLoader`、`commands/extensions`、`config/extensions`、Config 的扩展参数与 `GeminiCLIExtension`、telemetry 的 `Extension*Event`；cli 的 `extensionRegistryClient`、`ui/state/extensions`、`useExtensionRegistry`、`useConfirmUpdateRequests`（无命令再往确认槽放请求）、`views/ExtensionDetails`、`AppContainer` / `DialogManager` / 通知链的扩展更新态、`CommandKind.EXTENSION_FILE` 与三处命令加载/冲突处理、`--list-extensions`、settings 的 `extensions` / `admin.extensions` / `experimental.extension*` 段。
- **2c-4a 策略引擎与安全检查器（已做，`11c3694da`）**：core-shell 的 `policy/` 只留 `types.ts`（`ApprovalMode` / `PolicyDecision`）与 `utils.ts`（`@file` 读取在用），删 policy-engine / config / toml-loader / integrity / sandboxPolicyManager / stable-stringify 与 `safety/` 整目录；Config 去掉引擎与策略对话框请求；MessageBus 不再持有引擎；sandbox 删 linux / macos / windows 平台管理器，只留命令安全分类；cli 删 `config/policy.ts`、`PolicyUpdateDialog`、`LoopDetectionConfirmation` 与循环检测确认链，提示模板 `!{…}` 注入的检查改按审批档位（yolo 放行，其余要确认）。
- **2c-4b 本地 shell 执行 + 本地工具循环（已做，`cedc8306c`，用户拍板「`!` 模式不需要，都让模型跑」）**：core-shell 删 `shellExecutionService` / `executionLifecycleService` / `sandboxManager` / `getPty` / `sandbox/`（命令安全分类随 PTY 退场），`shell-utils` 只留 `spawnAsync` / `escapeShellArg` / `hasRedirection`，tree-sitter 的 bash 解析（1.8 MB）出产物；cli 删 `!cmd` 直执行、`cmd &` 后台任务与列表、交互式 PTY 输入、`!{…}` 模板注入、`useGeminiStream` / `useToolScheduler` / `ToolConfirmationQueue` / `ToolConfirmationMessage` / `AppRig`（本地循环的测试夹具）、shell / 后台任务的键位（Tab / Shift+Tab / Ctrl+B / Ctrl+L / Ctrl+K）与快捷键提示；`{{args}}` 替换改由新的 `ShorthandArgsProcessor` 承担；Cloud Shell 的 `.env` 脱敏改为「不可信目录就脱敏」。
- **2c-5a 遥测云端 + agents 加载器（已做，`a02d7ba2b`）**：core-shell 的 `telemetry/` 只留 `uiTelemetry`（`/stats` 读的会话内指标，已无生产者）、`startupProfiler`（只走 debugLogger）、`llmRole`、`tool-call-decision`；删 `context/`（工具输出掩码）、keychain 三件、`agents/agentLoader` + `registry` + `auth-provider`（js-yaml 出产物）、`utils/events` 的遥测与 agents 通道；Config 去 `telemetry*` / `agentRegistry` / `enableAgents` / `contextManagement`。cli 删 `AgentConfigDialog` / `NewAgentsNotification` / `useFlickerDetector`、`@agent` 补全与 `@agent` 提示词注入、slash 处理器的 `agentConfig` 动作、`logSlashCommand` / `logModelSlashCommand` / `logCliConfiguration` / `recordSlowRender` / `recordExitFail` 调用点；settings 去 `telemetry` 段、`enableAgents`、`contextManagement` 段与两个实验档位；`registerTelemetryConfig` 改名 `registerConfigForDispose`。
- **2c-5b Google LLM 客户端栈残余（已做，`2c0d74c28`）**：core-shell 删 `tools/definitions`（含 61 KB 模型族工具声明）、`tool-registry`、`grep-utils`、`schemaValidator`（ajv）、`confirmation-bus/message-bus`、`scheduler`、`policy/utils`、`checkpointUtils`（zod）、`commands/{init,restore,memory}`、`services/{gitService（simple-git）,memoryService,memoryPatchUtils,sessionScratchpadUtils,environmentSanitization}`、`code_assist`、availability 引擎、`fallback`、`core/{contentGenerator,geminiRequest,agentChatHistory,tokenLimits}`、`voice/geminiLiveTranscriptionProvider` 与 `utils/` 下二十余个孤儿（含 `fetch`——undici 852 KB）；`tools.ts` 只留结果形状与 `@file` / glob 的最小基类（ajv 校验与 MessageBus 审批机制退场），`tool-names` 只留 19 个常量，`scheduler` / `confirmation-bus` 只留类型，`errors.ts` 去 Google 错误解析，Config 去 contentGenerator / tier / quota / experiments / embedding / vertexAi / toolRegistry / messageBus / gitService；`ThinkingLevel` 改 `import type`，core-shell 不再值引用 `@google/genai`。cli 删 `AboutBox` / `UserIdentity` / `ModelStatsDisplay` / `ToolStatsDisplay` / `QuotaStatsInfo` / `ModelQuotaDisplay` / `InboxDialog`（收件箱无入口）/ `autoMemory` 与 about / stats 历史项类型，`StatsDisplay` 去 Google 身份与额度行，settings 去 `security.auth` / `billing.vertexAi` 与 Cloud Shell 环境处理，`usePromptCompletion` 改空壳（幽灵文本需要本地 LLM），`/voice` 只走 whisper（gemini-live 需 Google API key，fork 不可用），`@` 路径解析直接构造 `GlobTool` / `ReadManyFilesTool`，`GitService` 退出 `CommandContext`，`slashCommandProcessor` 的 `@google/genai` 改 `import type`。bundle 8.68 → 6.11 MiB。
- **2c-5c 产物瘦身与依赖清理（已做，`ed0f9f9f3`）**：esbuild 用空模块顶替 Ink 的 DEV 动态 `import('./devtools.js')`（react-devtools-core + ws ≈ 800 KB 的 chunk 不再发出），产物开启 `minifyWhitespace` + `minifySyntax`（保留标识符，栈里函数名仍可读），external 只剩 `.node`；删 `activityLogger`（devtools 活动上报，ws）、`devtoolsService` 空壳、`gitUtils`（GitHub issue / 发布信息，undici）、`resources/resource-registry`（MCP 资源）与 `@` 补全的资源候选、`WorktreeService` 类、`general.devtools` 设置；依赖表对齐存量（根去 node-fetch-native / simple-git / 六件 optional；cli 去 color-convert / extract-zip / simple-git / undici；core-shell 去 ajv / ajv-formats / fast-levenshtein / ipaddr.js / simple-git / tree-sitter / web-tree-sitter / zod-to-json-schema / json-stable-stringify / `@modelcontextprotocol/sdk`），`test-utils` 只剩文件系统夹具，bundle 不再拷贝 `docs/`（4.6 MB）、macOS 沙箱 profile 与扩展示例。bundle 6.11 → **3.61 MiB**（目录 4.0 MB，原 ≈ 14 MB）。
- **2c-5 之后还剩什么（可选，不影响功能）**：`comment-json`（esprima 300 KB，设置文件带注释读写——换 `jsonc-parser` 的 `modify`/`applyEdits` 可省约 260 KB，需新依赖与改 `commentJson.ts`）、`execa`（189 KB，`clipboardy` 也要它）、`yargs`、`tldts`（tough-cookie 的依赖）、Config 里约百个无人调用的 getter（纯类型面，无产物成本）。

**为什么 core-shell 是"收缩 Config"而不是删目录**：`config/config.ts` 原本 2015 行，构造时把 telemetry / agents / scheduler / toolRegistry / messageBus 接进来，`cli` 从桶文件 `index.ts` 导入 `Config`，tree-shaking 失效——每删一个模块都要顺手拆掉 Config 与 `index.ts` 里的接线。2c-5 做完后这条链已清空（Config 约 1300 行，`index.ts` 只导出仍存在的模块），`config.ts` 不再跟上游同步（决策 2 的终点）。bundle（`bundle/*.js` 字节数）：起点 12.46 MiB → 1a 12.42 → 第一轮 12.32 → 2a 12.28 → 2b 11.63 → 2c-1 11.50 → 2c-3 11.30 → 2c-4a 11.22 → 2c-4b 8.77（tree-sitter 与 PTY 随本地 shell 退场）→ 2c-5a 8.68 → 2c-5b 6.11（`@google/genai` / undici / ajv / simple-git 出产物）→ 2c-5c **3.61**（devtools chunk 不再发出 + 去空白压缩；未压缩口径约 5.3）。余下大头是 Ink / React 渲染面本身。

**顺序决定（2026-12-20）**：先收缩、后迁上游 TUI 修复——2b / 2c 都在上游 churn 最大的文件上（`AppContainer` +499、`useGeminiStream` +421），先把死代码清掉，再把上游修复迁到干净的文件上，避免在同一处改两遍。

删除顺序：先摘入口（命令注册、设置面板、`AppContainer` 挂载），再删 core-shell 里确认无引用的模块（依赖图核实），最后动 `ui/` 深处的组件（有快照测试撑着）。护栏：`make build && make bundle` + fork 测试套 + bundle 体积前后对比 + 一次对 dev server 的冒烟（登录 → 新会话 → 一轮 → usage 帧）。**fork 测试套的现状**：`make test` 不是绿的——2026-12-20 基线 100 失败 / 5499 通过，其中 1a 修掉 4 个（技能激活走 submit_prompt 的旧断言、设置命令与 About 的品牌文案、IDE nudge、ToolsList），1a + 第一轮 + 2a 之后 91 失败 / 5341 通过（失败数不变：删掉了本就失败的用例，又修了同样多的），2b 之后 86 失败 / 5220 通过（差集为空，少的是随认证链一起删掉的用例），2c-1 之后 76 失败 / 5114 通过、2c-2 之后 76 / 5088、2c-3 之后 75 / 4989、2c-4a 之后 65 / 4959、2c-4b 之后 57 / 4555、2c-5a 之后 57 / 4519、2c-5b 之后 52 / 4447、2c-5c 之后 52 / 4330（差集都为空；2c-5b 顺带修好两个 `@` 路径 glob 回退测试——改为直接构造 `GlobTool` 后真实执行；`make lint` 在 `scripts/start.js` 上有一个既有报错，与本轮无关）；剩下的几乎全是 core-shell 的策略引擎测试与品牌快照（上游 Google 生态的），1b 删模块时一并清。判断"我的改动有没有破坏"用**前后失败清单的差集**，不看总数。

**约定**：服务端基址来自 `LANGVIS_SERVER_URL`（缺省 `http://localhost:3000`，模块加载时定死，改了要重启）；`types.ts` 是主仓类型的**手工镜像**，主仓 `src/shared/types/events.ts` 变了要同步；`agent-protocol.ts` 只 import `../agent/types.js` 与 `../tools/tools.js`（`Kind`），不碰上游其他面；模块级状态（绑定 id、会话单例、待迁移监听）在测试里要显式重置；新文件用 langvis 前缀命名（`LangvisStatusLine`、`langvisDefaults`），一眼能与上游文件区分；对上游文件的改动尽量收口到 hook 与组件的"接线处"，不在渲染函数深处改；品牌文案统一 langvis CLI，版本 0.1.0 并标注 fork 血统。

## 4. 数据模型

没有数据库。持久化只有登录态文件，进程内状态如下。

**`~/.langvis/cookies.json`**：`tough-cookie` 的 `serializeSync()` 结果（cookie 数组，含 `better-auth.session_token`）；每次请求后回写（`persistCookies`）；宿主注入时不读不写。文件损坏时从空 jar 开始并告警。

**进程内（`agent-protocol.ts` 模块级）**

| 状态                                                              | 含义                                                                     | 生命周期                      |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------ | ----------------------------- |
| `conversationId`                                                  | 当前绑定的会话                                                           | `setLangvisConversation` 改写 |
| `session`                                                         | 当前 `LangvisSession` 单例                                               | 换绑定时 dispose 后重建       |
| `pendingListeners`                                                | 换绑定时从旧会话摘下、待新会话继承的订阅回调                             | 新会话 `getSession` 时消费    |
| `LangvisSession.cursor`                                           | 续传游标 `{jobId, seq}`（生命周期见 §1 不变量）                          | 随会话                        |
| `LangvisSession.trajectory`                                       | 本进程下发过的全部 `AgentEvent`                                          | 界面读取；换会话即弃          |
| `silencedCalls` / `liveOutput` / `children` / `announcedChildren` | 静默集、bash 输出尾部窗口（240 字符）、子 agent 聚合表、已通报的子 agent | 随会话                        |
| `models.ts` 的模型 / 技能 / 当前会话记录                          | 启动预热结果、绑定时的会话记录                                           | 进程级，重启刷新              |

## 5. 核心流程

没有持久化状态字段。会话层面的业务状态（在途 / 空闲 / 断线）由 SSE 与轮询的切换体现，不另设字段。

### 场景 A：启动——登录确认与绑定（spec §4.1）

```mermaid
sequenceDiagram
    autonumber
    participant CLI as gemini.tsx<br/>（cli 入口）
    participant Auth as core/auth.ts<br/>initializeLangvis
    participant Client as LangvisClient
    participant Models as models.ts
    participant AP as agent-protocol.ts
    participant SRV as langvis 服务端

    CLI->>Auth: initializeLangvis(settings)
    Auth->>Client: requireSession()
    Client->>SRV: GET /api/auth/get-session（cookie）
    alt 未登录且环境给了邮箱密码
        Client->>SRV: POST /api/auth/sign-in/email
        Client->>Client: persistCookies()
    else 未登录且没有
        Client-->>CLI: LangvisNotLoggedInError → 提示并退出
    end
    Client->>SRV: GET /api/conversation/workspace?workspacePath=cwd
    alt 该目录没有会话
        Client->>SRV: POST /api/conversation（New chat，审批档位种子）
    else 有
        Client->>SRV: GET /api/conversation/:id/messages（历史重放）
    end
    Auth->>AP: setLangvisConversation(id) + setLangvisConversationRecord
    Auth->>Models: 预热 /api/models 与 /api/agent/skills（并行，必须 await）
    Auth-->>CLI: { conversationId, resumed }
    CLI->>CLI: initializeApp（主题校验、IDE 分支）→ 渲染
```

**要点**：预热必须 `await`——上游 `Config` 构造时快照 `getLangvisModelDefinitions()`，缓存未就绪则模型对话框只剩 Manual 且永不刷新。上游的认证状态机与认证对话框已删（2b），界面挂载时必然已登录。

**异常**：登录确认、绑定会话、历史回放任何一步失败，入口都打印 `langvis: login required（原因）` 并以 `FATAL_INPUT_ERROR` 退出——括号里才是真实原因（后端连不上时是 `fetch failed`，先查 `LANGVIS_SERVER_URL` 与网络）；预热失败只告警，不阻断启动。

### 场景 B：发消息与拉流（spec §4.2）

```mermaid
sequenceDiagram
    autonumber
    participant UI as useAgentStream
    participant Proto as LegacyAgentProtocol
    participant Sess as LangvisSession
    participant SSE as LangvisSSE
    participant Client as LangvisClient
    participant SRV as langvis 服务端

    UI->>Proto: subscribe(cb)
    Proto->>Sess: ensureStarted()（订阅即挂流）
    Sess->>SSE: start()
    SSE->>SRV: GET /api/chat/activate/:id（cookie，可带 sinceJob/sinceSeq）
    SRV-->>SSE: data: connected
    SSE-->>Sess: onOpen
    Sess-->>UI: initialize（只发一次）
    UI->>Proto: send({ message })
    Proto->>Sess: send
    Sess->>Client: startChat(id, text, clientRequestId)
    Client->>SRV: POST /api/chat/start/:id
    SRV-->>Client: { messageId, jobId }
    Client-->>Sess: streamId = messageId
    Sess-->>UI: { streamId }
    SRV-->>SSE: data: run_events { events[...] }
    SSE-->>Sess: onFrame
    Sess->>Sess: 游标推进到 events.at(-1).seq
    Sess-->>UI: AgentEvent × n（translate）
```

**要点**：`clientRequestId` 是本次提交的幂等键（随机 UUID），网络层重发同键不会重复入队。`streamId` 用 turn 锚 `messageId`，界面据此把事件归到本轮。翻译规则见下表。前一轮在跑时服务端回 `queued` 帧，终端加"已排队"条目。

**RunEvent → AgentEvent**

| 服务端事件                             | 终端事件                                                                                                                                                                      |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `start`                                | `agent_start`                                                                                                                                                                 |
| `text_chunk` / `thought`               | `message`（role agent；text / thought）                                                                                                                                       |
| `tool_call`                            | `tool_request`（`requestId = callId`；`_meta.legacyState` 带显示名、描述、按工具名推断的 `Kind`）；`response_user` 与 `call_subagents` 静默                                   |
| `tool_progress`                        | `tool_update`；bash 的 `stdout/stderr` 流折成 `progressMessage`（尾部 240 字符的最后一行）；`awaiting_input` 加发 `elicitation_request`（`_meta.runId`）；子 agent 负载走聚合 |
| `tool_result`                          | `tool_response`（输出摘要 ≤500 字符）；`edit_file` 的 old/new 渲染为 diff                                                                                                     |
| `tool_error`                           | `tool_response`（`isError`）                                                                                                                                                  |
| `final` / `cancelled`                  | `agent_end`（completed / aborted）                                                                                                                                            |
| `interrupted` / `error`                | `agent_end`（failed）**再** `error`（`fatal`；`status` 由 `rpcStatusOf(code)` 映射）                                                                                          |
| `audio`                                | `custom: audio { filePath, voice }`                                                                                                                                           |
| `loop_usage`                           | `custom: loop_usage { used, total }`（上下文用量；不借上游的 `usage`）                                                                                                        |
| `upstream_retry` / `context_compacted` | 同名 `custom`（非终态）                                                                                                                                                       |

**StreamFrame → 终端事件**

| 帧                   | 终端事件                                                                    |
| -------------------- | --------------------------------------------------------------------------- |
| `connected`          | 只触发一次 `initialize`                                                     |
| `job`                | `custom: job { jobId, turnId, status, attempt, reason? }`（界面进入响应中） |
| `run_events`         | 逐条翻译（上表），并推进游标                                                |
| `queued`             | `custom: queued { content }`                                                |
| `resync`             | 异步重画（场景 C），不直接发事件                                            |
| `conversation_usage` | `custom: conversation_usage { used, total, runUsage? }`                     |
| `loop_usage`         | `custom: loop_usage { used, total }`                                        |
| `idle_close`         | 转空闲轮询（场景 D），不发事件                                              |

**子 agent 聚合**：`call_subagents` 的 `tool_progress` 负载带 `childRunId`——首次 `{childRunId, brief}` 登记子 agent 并发一条 `tool_request`（虚拟 `requestId = 父调用#子run`，`name: subagent`），之后 `{childRunId, event}` 把子运行的事件折进 `activities`（thought / tool_call ≤160 字符、结果状态）与 `result`（text_chunk 累加），每次更新发 `tool_update`，负载 `_meta.subagentProgress` 是上游子 agent 展示组件现成的对象。父调用的 `tool_result` 清掉 `subagentParent`。

**异常**：`ensureStarted` 首连失败 → 就绪承诺拒绝（`send` 随之失败），SSE 自身仍在退避重连，下一次 `ensureStarted` 重新等；连接中途断开且已 `opened` → 发非致命 `error`（UNAVAILABLE，"auto-reconnecting"）让界面提示，不结束本轮。

### 场景 C：断线续传与重画（spec §4.3）

```mermaid
sequenceDiagram
    autonumber
    participant SSE as LangvisSSE
    participant Sess as LangvisSession
    participant SRV as langvis 服务端
    participant Client as LangvisClient
    participant UI as useAgentStream

    SRV--xSSE: 流断开（网络 / 服务端重启）
    SSE->>SSE: onClose(err) → 退避 5s·2^n（≤60s）
    SSE->>SRV: GET activate?sinceJob=job_1&sinceSeq=42（游标取重连那一刻的值）
    alt 流仍在
        SRV-->>SSE: run_events（seq 43 起）
        SSE-->>Sess: onFrame → 翻译、游标推进
    else 游标失效
        SRV-->>SSE: resync { reason }
        SSE-->>Sess: onFrame(resync)
        Sess->>Sess: paused = true（其后帧进 pausedFrames）
        Sess->>Client: getMessages(id)
        Client->>SRV: GET /api/conversation/:id/messages
        SRV-->>Client: 消息快照
        Sess->>Sess: cursor = undefined
        Sess-->>UI: custom: resync { reason, messages }（重画历史）
        Sess->>Sess: paused = false → 回放 pausedFrames（在途作业从头回放）
    end
```

**要点**：`getSince` 是回调——重连那一刻才取游标，不用建连时的旧值。终态送达后游标即作废（§1 不变量）：此后重连是裸激活（服务端回放在途作业），不会撞过期流、不多余重画。

**异常**：快照拉取失败 → 重画事件带空消息列表（界面按空历史画），在途回放照常；重画期间新到的 `resync` 不会嵌套（`paused` 期间所有帧包括 resync 都进缓冲，按序处理）。

### 场景 D：空闲回收（spec §4.4）

```mermaid
sequenceDiagram
    autonumber
    participant SRV as langvis 服务端
    participant SSE as LangvisSSE
    participant Sess as LangvisSession
    participant Client as LangvisClient
    participant UI as useAgentStream

    SRV-->>SSE: data: idle_close
    SSE-->>Sess: onIdleClose()，SSE stop()（不重连）
    Sess->>Sess: idleClosed = true，opened = false
    loop 每 20 秒
        Sess->>Client: getActiveJob(id)
        Client->>SRV: GET /api/chat/session/:id
        alt 有在途作业
            Sess->>Sess: ensureStarted() → 重新挂流（裸激活，从头回放）
        else 没有
            Sess->>Sess: 继续轮询
        end
    end
    UI->>Sess: send（空闲期间发消息）
    Sess->>Sess: idleClosed → 先重新挂流，再 startChat
```

**要点**：空闲轮询的 timer `unref()`，不会拖住进程退出；`dispose` 清掉它。

**异常**：轮询请求失败只告警、继续排下一次；`ensureStarted` 在 `idleClosed` 时重置 SSE 与就绪承诺，像首次启动一样重新等 `connected`。

### 场景 E：表单往返（spec §4.5）

```mermaid
sequenceDiagram
    autonumber
    participant SRV as langvis 服务端
    participant Sess as LangvisSession
    participant UI as useAgentStream<br/>AskUserDialog
    participant Client as LangvisClient

    SRV-->>Sess: tool_progress { status: awaiting_input, message, schema }
    Sess-->>UI: tool_update（executing）+ elicitation_request（requestId = callId，_meta.runId）
    UI->>UI: schema → Question[]，弹 AskUserDialog
    UI->>Sess: send({ elicitations: [{ requestId, action: accept, content, _meta }] })
    Sess->>Client: submitHumanInput(runId, answers, requestId)
    Client->>SRV: POST /api/human-input/:runId { action: submit, data, requestId }
    SRV-->>Client: 200
    UI-)Sess: 用户放弃表单 → send({ elicitations: [{ action: cancel }] })
    Sess->>Client: cancelHumanInput(runId, requestId)
```

**要点**：`requestId` 必须带上——子 agent 越级上报的请求靠它把答案送回发起提问的子 run（见 [人机协同](../hitl/tech.md)）；`runId` 在事件的 `_meta` 里。放弃走 `cancel`，服务端按拒绝处理。

**异常**：`_meta.runId` 缺失 → 告警并跳过该条；提交失败 → `send` 拒绝，界面按错误提示。

## 6. 运行形态

| 维度         | 手跑（本机）                                                 | 托管（网页终端）                                                                        |
| ------------ | ------------------------------------------------------------ | --------------------------------------------------------------------------------------- |
| 启动者       | 用户：`gemini`（alias）或 `node bundle/gemini.js`            | 服务端 `TerminalServer` 在 PTY 里 `spawn(process.execPath, [bundle/gemini.js])`         |
| 工作目录     | 用户所在的目录                                               | `LANGVIS_CLI_CWD` 或每服务进程一个临时目录（见 [网页终端](../terminal/tech.md) 决策 4） |
| 登录态       | `~/.langvis/cookies.json`；首次可用 `LANGVIS_EMAIL/PASSWORD` | `LANGVIS_SESSION_COOKIE` 注入，不落盘                                                   |
| 服务端基址   | `LANGVIS_SERVER_URL`（缺省 `http://localhost:3000`）         | 服务端按 `X-Forwarded-Proto` + `Host` 注入                                              |
| 工作目录信任 | 上游的 FolderTrust 对话框（不可信目录禁 yolo）               | `GEMINI_CLI_TRUST_WORKSPACE=true` 直接信任                                              |
| 语音回复     | 系统播放器播放                                               | **无声**（§11 R1，待修）                                                                |
| 非交互       | 已砍（spec §4.9 待做）                                       | 不适用                                                                                  |
| 输出         | 真 TTY                                                       | PTY `xterm-256color`，无 truecolor 时会话气泡退化                                       |

## 7. 界面组成（我们加的部分）

- **状态行** `LangvisStatusLine`：模型 · 会话 · 审批档位 · 上下文用量；`TurnUsageDisplay` 在一轮终态后追加本轮 token（`conversation_usage` 帧的 `runUsage`），新一轮清空；`Spinner` 在思考 / 执行间切换。
- **流式渲染**：`text_chunk` / `thought` 走上游消息流；`tool_request/update/response` 走上游工具卡（bash 的 `progressMessage`、`edit_file` 的 diff、`Kind` 推断的图标）；子 agent 走上游的子 agent 卡（`subagentProgress`）。
- **提示行**：`queued`（已排队）、`upstream_retry`（上游重试中）、`context_compacted`（已压缩）、`interrupted` / `failed` 的 `/retry` 提示、`resync` 重画。
- **对话框**：`AskUserDialog`（表单）、`RewindDialog`（回退点）、`ModelDialog`（动态模型集）、`SessionBrowser`（后端会话）。
- **命令**：上游保留 `/help` `/commands` `/shortcuts` `/copy` `/editor` `/theme` `/settings` `/quit` `/voice`；我们的 `/resume` `/clear` `/rewind` `/retry` `/model` `/skills`；待删 `/chat` `/agents`。

## 8. 非功能性设计

- **可靠性**：`abort()` 吞掉服务端 404——运行已结束正是想要的终态，不让它击穿为未捕获拒绝；监听回调抛错只告警，不影响其他监听者；就绪承诺挂空 catch，防 unhandled rejection。
- **性能与容量**：子 agent 聚合每卡只保留最近 8 条活动展示，brief 与活动文本截断（60 / 160 字符）。
- **一致性与并发**：`send` 是串行 `await`；界面层的审批档位 PUT 另有一条串行链。

其余条目与 §1 的不变量、§5 的翻译表逐条对应（续传游标、终态必配 `agent_end`、重画帧缓冲、cookie 明文、类型镜像），不在此复述。

## 9. 可观测性与运维

- **日志**：`debugLogger`（`--debug` 开）记 SSE 错误、帧解析失败、空闲轮询失败、表单缺 runId、取消失败；面向用户的只有入口的登录提示与界面的错误事件。
- **开关与配置**：`LANGVIS_SERVER_URL`（基址）、`LANGVIS_EMAIL` / `LANGVIS_PASSWORD`（首次登录兜底）、`LANGVIS_SESSION_COOKIE`（宿主注入）。没有运行时开关。
- **运维**：换账号 = 删 `~/.langvis/cookies.json`；服务端换域名 = 改 `LANGVIS_SERVER_URL` 并删 cookie 文件（cookie 按域存）。

## 10. 构建、测试与升级

**构建**：fork 仓 `make build`（各包 tsc + 拷贝）→ `make bundle`（esbuild 打成 `bundle/gemini.js` 与 chunk，先清空产物目录——esbuild 不清旧 chunk，历史产物混存会跑旧代码）。改了 `core-shell` 必须两步都跑；网页托管用的就是这个 bundle。

**测试**（桥接——改翻译表、游标逻辑、空闲轮询的任何一条都要先改这些测试）：

| 场景 / 规则                                                                                                                     | 测试                     |
| ------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| `connected` → `initialize` 只一次；`job` 帧与用量透传；幂等键                                                                   | `agent-protocol.test.ts` |
| 游标推进与回传；`interrupted` / `error` 的 `agent_end` 顺序；非终态信号不触发 `agent_end`；终态作废游标                         | `agent-protocol.test.ts` |
| `resync` 压后重放；首连失败后重连就绪；`idle_close` 轮询与重新挂流；空闲期间 `send`；表单 `requestId`；`loop_usage` 走 `custom` | `agent-protocol.test.ts` |
| 心跳忽略；游标取重连那一刻的值；首连失败退避；`idle_close` 不重连；`stop()` 后不再重连                                          | `sse.test.ts`            |
| 消息快照 → 终端历史项与恢复记录                                                                                                 | `messages.test.ts`       |

- fork 共 482 个测试文件（`make test`；测试套现状与判断改动的口径见 §3.5 删除顺序的护栏段）。
- **不测与原因**：没有对 langvis 服务端的 e2e——契约靠本仓的 e2e 从服务端侧盖住，终端侧靠手验冒烟（登录 → 新会话 → 一轮 → usage 帧）。

**升级上游**（没有固定节奏；fork 点 2026-09-12 后未再合过）：

1. 先看上游 `packages/core/src/agent/types.ts`（`AgentEvent` 契约）与 `packages/cli/src/ui/AppContainer.tsx` / `useGeminiStream.ts`（我们的消费面是 `useAgentStream`，它替代了上游这个 hook）有没有变——这两处是必撞点。
2. core-shell 一侧不再 diff 合并：收缩后它只剩 `cli` 仍在消费的模块，上游 core 的修复按 §10 分流清单只挑类型 / 纯函数级别的改动手动搬；`langvis/` 目录是我们的。
3. 按 §3.3 的 patch 面表逐文件合上游的改动——每个文件先看我们的改动还在不在（`git log -p <file> --since=2026-09-12`），再决定取舍。
4. `make typecheck && make test && make build && make bundle`，然后对 dev server 冒烟。

**第一轮分流结果（2026-12-22，上游 `9c1b0a610..84cf74b13` 共 274 提交）**：逐条试套，套得上且属于我们消费面的入库，其余按下面的理由归类，下次升级不必重判。

| 归类               | 上游提交                                                                                                                                                                                                                                                                       | 说明                                                                                                                                                                          |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 已迁：TUI 渲染     | `e09d9d727` `03692f8b7` `c9096a847` `efcf66b94` `c10f094ee` `3be3d4424` `96f771f41`                                                                                                                                                                                            | 负尺寸防护、双宽字符折行、Ctrl+O 滚动与清屏、宽度防抖刷新、内联模式限高与历史重渲染上界（新增 `useStaticHistoryStartIndex`）                                                  |
| 已迁：输入与状态行 | `fb972b2f8` `5b71659d5` `a3d69c142` `8e70c862f` `08add4335`                                                                                                                                                                                                                    | 选择列表确认键、Ctrl+C 不清空输入、stdin 暂停态、重试进度指示器（`retryStatus` 从我们删掉的 `useGeminiStream` 搬进 `useAgentStream`）、`/model <name>` 直接切模型             |
| 已迁：设置         | `a713410ab` `bdc1bd25d` `f41d0bc8f`                                                                                                                                                                                                                                            | 占位符在废弃设置迁移后保留、`.env` 加载后再解析一遍、不可信目录的 workspace 设置只读                                                                                          |
| 已迁：进程与杂项   | `5e2f62e77` `451a02ff0` `a2426f786` `fab25fc8e` `478f771f9` `984f123c6` + 第一批纯函数                                                                                                                                                                                         | 退出清理单飞且只跑一次、信号退出码（130/143/129）、`getSafeGitEnv` 禁交互凭据、管道 stdin 读到 EOF、无头模式的目录信任、Windows ConPTY 光标；纯函数批见 fork 提交 `5eae8fd97` |
| 不迁：能力已删     | MCP / IDE / hooks / 扩展 / 沙箱 / 策略 / OAuth / 遥测 / 自动更新 / 本地 LLM 客户端 / 本地会话录制 / ACP 相关（`60f8082b1` `bfb26ed80` `2245ebd24` `204db94ae` `592d4420b` `2ecf9dce4` `04e39e5dc` `d3c70e73c` `d1cc08a8a` `e3ee5bc6f` `249d51c26` `196c772a9` `5e5e9a32d` 等） | 落点模块在收缩里已整条删除，或只服务本地循环：重试/429 事件由服务端产生、`core/client.ts` 是空壳、`chatRecordingService` 只剩类型、代理已被我们置空                           |
| 暂缓：要设计       | `65454d01f`（spinner 独立渲染） `0b67eec9b`（terminalBuffer 抖动）                                                                                                                                                                                                             | 都在 `AppContainer` 的渲染主干上，与已迁的同步输出、宽度防抖有重叠，需要单独一轮对着 live 效果做                                                                              |

**护栏口径**：每轮 `tsc --build`（含测试）/ `make build` / `make bundle` / eslint `--max-warnings 0` / prettier 全绿，全量测试按**失败清单差集**判（基线 52 条，几乎全是品牌快照）；`build_package.js` 现在构建前清空 `dist/`——`tsc --build` 是增量的，已删源文件的旧产物会留在 `dist` 里继续满足别处的 import，让 typecheck 护栏失效（`cleanup.ts` 曾因此一直引用已删的 `ShellExecutionService`）。

## 11. 风险与待确认

- **R1 宿主场景的语音没有出口**：网页托管的终端跑在服务器的 PTY 里，`playLangvisAudio` 在服务器上找播放器——找不到就静默；`useAgentStream` 里打可点击链接的分支要求 `data.hosted === true`，而服务端从不置 `hosted`。结果：网页里语音回复无声无提示。修法：桥接按 `LANGVIS_SESSION_COOKIE` 是否存在判定宿主模式并置 `hosted`，链接指向 `/api/files/play/`（浏览器带登录态可播）。
- **R2 `types.ts` 手工镜像会漂**：主仓新增事件类型而镜像未同步时，新事件被 `default` 丢弃，界面无感地少显示一样东西。没有机器检查。修法：从主仓 `src/shared/types/events.ts` 生成，或在两仓各加一条对照测试。
- **R3 基址模块加载时定死**：`LANGVIS_SERVER_URL` 改了要重启终端；托管场景由服务端每次建连注入，所以没问题。
- **R4 没有本地登录命令**：启动失败时入口提示 `langvis: login required（原因）` 与要设的环境变量（`LANGVIS_SERVER_URL`、`LANGVIS_EMAIL` / `LANGVIS_PASSWORD`），没有交互式的登录办法（spec §4.1）。待办：`/login` 命令。
- **R5 非交互模式未接线**：spec §4.9 按目标写，现状已砍。待做。
- **R6 上游同步债**：fork 点 2026-09-12，之后没有再合过上游；`agent/types.ts`（AgentEvent）与 `AppContainer` / `useAgentStream`（替代了上游的 `useGeminiStream`）的消费面是升级时必撞的两处，core-shell 一侧已不再做 diff 合并（见 §2 的 core-shell 决策）。
- **R7 cookies.json 明文**：同 [用户与登录](../user/tech.md) §9 R3，接受。
- **R8 没有终端侧 e2e**：fork 对服务端的契约只靠本仓 e2e 从服务端侧盖住；终端侧回归靠手验。

| 问题                     | 影响                       | 负责人   | 状态 |
| ------------------------ | -------------------------- | -------- | ---- |
| 宿主场景语音出口（R1）   | 网页里语音回复无声         | EverSeen | 待修 |
| `/login` 命令（R4）      | 本地首次登录只能靠环境变量 | EverSeen | 待做 |
| 非交互模式（R5）         | 脚本 / 管道无法调用        | EverSeen | 待做 |
| 类型镜像的机器检查（R2） | 新事件类型静默丢失         | EverSeen | 待定 |
| 上游同步（R6）           | 跟不上上游修复             | EverSeen | 待定 |
| 终端侧 e2e（R8）         | 回归靠手验                 | EverSeen | 待定 |
