# 可观测性 · 前端方案

> 负责人：EverSeen　更新：2026-12-19
> 所属方案：[tech.md](tech.md)　接口：[tech.api.md](tech.api.md)
>
> 基线写完整的前端设计；变更只写改动涉及的部分，且写改动后的完整内容，未变的章节整节删掉。不复述 spec，引用它的章节号。
> 按功能点组织：一个功能点 = 一个页面或一个交互，对应 spec §5.x，它的组件、状态、接口、UI 状态、交互全在这一节里。跨功能点的东西只在 §1 写一次。

这一层的客户端是终端 CLI（`langvis-cli` 仓库，gemini-cli 的衍生），不是网页端；路径都相对 `langvis-cli` 仓库根。网页端不做任何仪表盘（spec §2）。读接口（[tech.api.md](tech.api.md)）没有前端消费者——它们给 agent 与排查用。

## 1. 全局

**入口表**：CLI 没有路由，入口是聊天视图里的状态行。

| 入口               | 位置                                               | 功能点 | 谁能访问 |
| ------------------ | -------------------------------------------------- | ------ | -------- |
| 聊天视图底部状态行 | `AppContainer` → `StatusRow` → `LangvisStatusLine` | §3.1   | 登录用户 |

**组件树**

```text
AppContainer (packages/cli/src/ui/AppContainer.tsx)
└── StatusRow (packages/cli/src/ui/components/StatusRow.tsx)
    ├── ContextUsageDisplay                      → 上下文占用（既有）
    └── LangvisStatusLine (packages/cli/src/ui/components/LangvisStatusLine.tsx)
        └── TurnUsageDisplay（新建，packages/cli/src/ui/components/TurnUsageDisplay.tsx） → §3.1 本轮用量行

useAgentStream (packages/cli/src/ui/hooks/useAgentStream.ts)        ← 作业流帧 → 状态
langvis/types.ts · agent-protocol.ts (packages/core-shell/src/langvis/) ← 帧类型与解析
```

**共享状态**

| 状态                | 类型   | 放哪                                                                    | 谁用                                         |
| ------------------- | ------ | ----------------------------------------------------------------------- | -------------------------------------------- |
| `conversationUsage` | 服务端 | `useAgentStream` 的 state（:104–108），经 `UIStateContext` 下发（:970） | `LangvisStatusLine` 的上下文占用与本轮用量行 |

**约定**：帧的类型在 `packages/core-shell/src/langvis/types.ts`，解析在 `agent-protocol.ts`——先改这两处，CLI 层只消费解析后的事件；数字千分位，不缩写。

## 2. 决策与取舍

### 决策 1：本轮用量走作业流的 `conversation_usage` 帧，不让 CLI 再调读接口

- **备选**：作业结束后 CLI 调 `GET /api/observability/runs/:jobId` 取 `usage`。
- **为什么选它**：终态后的那一帧本来就发（`job-runner.ts` 在 `finalizeTurn` 之后发 `conversation_usage`），多带一个字段就到终端，不用第二次请求，也没有权限与失败分支；读接口留给 agent 与排查。
- **何时重新考虑**：终端要展示按来源拆的用量（主循环 / 压缩 / 子 agent）时，改调读接口。

## 3. 功能点

### 3.1 本轮用量行（spec §5.3）

一轮结束时，状态行显示这一轮的 token 用量——输入、输出、缓存命中——并标明是服务商回报还是估算。入口见 §1。

**组件**：`TurnUsageDisplay`（新建，与 `ContextUsageDisplay` 同一命名风格），挂在 `LangvisStatusLine` 的上下文占用之后（`LangvisStatusLine.tsx:104–106` 渲染上下文百分比的位置之后）。

**帧契约**（对 jobs 接口契约里 `conversation_usage` 帧的新增字段，additive；服务端 `usageFrame` 按 `rootJobId` 汇总本作业全部运行，含子运行）

| 字段              | 类型                                                                                 | 何时有                                            |
| ----------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------- |
| `used` / `total`  | number（既有）                                                                       | 每帧都有——视图占用与窗口                          |
| `runUsage`        | `null` 或 `{ promptTokens, completionTokens, cachedTokens: number \| null, source }` | 只有终态后的那一帧非空；连接建立时的首帧为 `null` |
| `runUsage.source` | `provider` / `estimate` / `mixed` / `none`                                           |                                                   |

**状态**

| 状态                         | 类型   | 放哪                                          | 失效 / 更新时机                                                      |
| ---------------------------- | ------ | --------------------------------------------- | -------------------------------------------------------------------- |
| `conversationUsage.runUsage` | 服务端 | `useAgentStream` → `UIStateContext`           | 收到终态后的 `conversation_usage` 帧时更新；用户发送下一条消息时清空 |
| 行是否可见                   | 客户端 | `TurnUsageDisplay` 内部（由 `runUsage` 推导） | 随 `runUsage`                                                        |

**数据流**

```mermaid
flowchart LR
    SSE[GET /api/chat/activate/:conversationId<br/>conversation_usage 帧] --> AP[agent-protocol.ts<br/>透传 runUsage]
    AP --> HOOK[useAgentStream<br/>setConversationUsage]
    HOOK --> CTX[UIStateContext]
    CTX --> LINE[LangvisStatusLine]
    LINE --> TUL[TurnUsageDisplay]
    SEND[用户发送下一条消息] -. 清空 .-> HOOK
```

**接口消费**：帧契约见 jobs 的接口契约 `GET /api/chat/activate/:conversationId`；本层不调 [tech.api.md](tech.api.md) 的任何接口。

| 接口                                      | 触发       | loading 表现 | 失败处理               | 重试     |
| ----------------------------------------- | ---------- | ------------ | ---------------------- | -------- |
| SSE `conversation_usage`（含 `runUsage`） | 作业终态后 | 无           | 帧没到就不显示，不报错 | 随流重连 |

**UI 状态**

- **服务商回报**（`source = provider`）：`Turn 48,210 in · 3,011 out · cache 21,000`（千分位，与状态行其余文案同为英文）
- **估算**（`source = estimate`）：同上格式，末尾加 ` (est.)`；`cachedTokens` 为 `null` 时不显示缓存一段
- **部分估算**（`source = mixed`）：末尾加 ` (partly est.)`
- **没有用量**（`source = none`，或 `runUsage` 为 `null`）：整行不显示——与今天一致，也是旧服务端与观测开关关着时的表现
- **新轮次开始**：清空，直到下一轮终态

**交互**：没有用户操作。边界：终态帧到达前用户已发送下一条消息——以清空为准，旧轮的用量不显示；重连后收到的首帧 `runUsage` 为 `null`，不会把上一轮的用量冲掉（`null` 不覆盖已有值，只有发送新消息才清空）。

**交互时序**

```mermaid
sequenceDiagram
    autonumber
    participant U as 用户
    participant Line as LangvisStatusLine
    participant Hook as useAgentStream
    participant API as 后端（SSE）

    API-)Hook: conversation_usage 帧（used / total / runUsage）
    Hook->>Hook: setConversationUsage({ used, total, runUsage })
    Hook->>Line: UIStateContext 更新
    Line->>Line: TurnUsageDisplay 按 source 选文案
    Line-->>U: 状态行显示本轮用量
    U->>Hook: 发送下一条消息
    Hook->>Hook: 清空 runUsage
    Line-->>U: 本轮用量行消失，直到下一轮终态
```

## 4. 性能与兼容

- **不动的部分**：上下文占用条（`ContextUsageDisplay` 与 `LangvisStatusLine` 的百分比）照旧消费 `used / total`——那是窗口占用，是估算，不是用量；本轮用量行是并排新增的一行，不是替换。
- **兼容**：字段是 additive——旧 CLI 忽略 `runUsage`，新 CLI 对旧服务端（帧里没有 `runUsage`）不显示这一行；服务端先发，CLI 随后发，顺序无关。
- **性能**：一个纯展示组件，没有额外请求。

## 5. 国际化与无障碍

- **i18n**：状态行其余文案是英文（`Context …`），本行同为英文——`Turn … in · … out · cache …`、`(est.)`、`(partly est.)`；不走本地化表。
- **a11y**：状态行是文本，终端读屏可读；不依赖颜色区分来源，用文字标注。

## 6. 测试范围

- **必须覆盖**：`agent-protocol.ts` 对带 / 不带 `runUsage` 的帧的解析；`TurnUsageDisplay` 三种 `source` 的文案与 `cachedTokens = null` 的省略；`runUsage` 为 `null` 时整行不渲染；发送新消息后清空、重连首帧的 `null` 不覆盖。
- **不测与原因**：千分位格式化（工具函数行为）。
