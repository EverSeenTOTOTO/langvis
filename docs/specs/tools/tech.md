# 工具与技能 · 技术方案

> 负责人：EverSeen　更新：2026-12-20
> 对应需求：[spec.md](spec.md)
> 分层：无独立 HTTP 契约（工具由模型调用，事件进作业流，帧见 jobs 的接口契约）；无客户端代码
>
> 本文是「工具与技能」的基线技术方案（概览 + 后端），细节增量于 [spec.md](spec.md)。

## 1. 概览

模型每一步能用到什么、加载过的东西怎么留住、产出怎么处理、子 agent 怎么问人——都由这一套机制决定。设计约束：不破坏前缀缓存；压缩后加载过的东西要留痕；调度要简单；以编码任务为核心。

```mermaid
flowchart LR
    CFG[会话配置 tools.preset] --> PRE[tool-presets.ts<br/>组 → inline / listed / off]
    PRE --> FIX[AgentService.prefix<br/>规则段 + 固定段]
    FIX --> VIEW[视图]
    LLM[模型服务商] -- tool_call 信封 --> LOOP[ReactLoop]
    LOOP -- 解析后 --> GUARD[LoopGuards 三道闸]
    GUARD -- 放行 --> CALL[ToolCall]
    CALL --> PIPE[ToolOutputPipeline<br/>observe → digest → report]
    PIPE --> TOOL[工具实现]
    TOOL -. 需要审批 .-> AUTH[AuthorizationProvider] -. 表单 .-> ASK[ask_user]
    CALL -- load --> RES[resource 行<br/>句柄] --> KEEP[保留区]
    CALL -- call_subagents --> SUB[子 run × N] -- 越级上报 --> ASK
```

**不变量**

- 固定段由预设决定、会话内不变；两段 system 在会话内不换，服务商前缀缓存才成立（context 的技术方案依赖这一点）。
- `control` 组恒内联；`internal` 组不在任何预设里、也不能被 `load`，只供 `document_store` 内部调用。
- 控制工具必须是一次响应里唯一的动作；连续读并发，写是栅栏。
- 守卫是唯一能拦动作的地方，在解析之后、执行之前——三道闸与作业共享用量池的口径见 spec §4.8，顺序与实现见 [ReAct 循环](../react-loop/tech.md) 决策 5。
- 加载记录 `resource { handle }` 是落库工件：镜像行与落库行一一对应——名单 `PERSISTED_EVENT_TYPES` 在 `src/shared/types/events.ts` 单处定义，执行器与运行器共用。
- 工具抛错不终止本轮（spec §4.3、[ReAct 循环](../react-loop/tech.md) §5.2）；预设关掉的、编造的工具名 → 抛错，整个作业失败。
- 子 agent 的提问与审批越级上报到人，父 agent 不介入。
- bash 命令先过分类器：只读白名单 + 工作目录子树内 + 不碰敏感路径才直放，其余整条一次授权；审批三档（default / auto / yolo）见 [人机协同](../hitl/spec.md)。

## 2. 决策与取舍

### 决策 1：预设驱动的固定段，不做硬编码的内置清单

- **备选**：所有工具 schema 硬编码在提示词里；逐会话自选工具集。
- **为什么选它**：产品取舍同 spec §2。实现上：预设是一份"组 → 呈现方式"的映射，`AgentService.prefix()` 按它渲染固定段并按内容缓存（`WeakMap<Prompt>` 与 `${preset}:${exclude}` 键）；固定段会话内不变，前缀缓存才成立。
- **何时重新考虑**：spec §2——预设多到难以命名。

### 决策 2：单一 `load` 工具按句柄懒加载，正文不随日志走

- **备选**：全部工具说明与技能正文内联进固定段。
- **为什么选它**：25 个音色 id、每份技能的全文常驻前缀会撑大开头并让它易变；`load` 回句柄与长度，日志只落 `resource { handle }`，正文由 `RunContextProjector` 按句柄现取、每个 run 只解析一次。保留区让加载过的正文不因轮次变老或压缩而丢失。
- **何时重新考虑**：无。

### 决策 3：读并发、写栅栏、控制工具独占

- **备选**：全部串行；全部并发。
- **为什么选它**：读工具无副作用，并发只省时间；写工具改变状态，独自执行才不会互相踩；控制工具决定对话走向，与别的调用同批会让控制流含糊。按发射序过批、结果按发射序收齐，模型看到的顺序稳定。
- **何时重新考虑**：无。

### 决策 4：子 agent 的工具集 = 父预设减 `call_subagents`，授权与父相同

- **备选**：子 agent 用独立预设；子 agent 可再派生。
- **为什么选它**：不嵌套避免派生失控；授权相同是因为子 agent 做的是父的任务，另立一套授权只会让人多答一遍。子 agent 的保留区各自独立，不共享、不落库。
- **何时重新考虑**：出现需要嵌套派生的任务形态。

### 决策 5：授权按路径持久，命令每次问

- **备选**：全部持久；全部每次问。
- **为什么选它**：路径持久与命令每次问的产品取舍同 spec §2。grant 的真相源是 `<workDir>/.langvis/grants.json`，跨 run、跨子 agent 继承；审批三档（default / auto / yolo）见 [人机协同](../hitl/spec.md)。
- **何时重新考虑**：spec §2 的条件。

### 决策 6：输出管线三段，审查留接入点不预置实现

- **备选**：每个工具自己处理产出。
- **为什么选它**：observe（转文本、untrusted 包装、超限落盘留桩）、digest（结构化摘要）、report（收口；时长由可观测性按 tool_call → tool_result 的事件时间差记）对所有工具一致，新增工具不必重写；内容审查是横切关注点，接入点在 `report` 之前，目前没有合规要求所以不预置空实现。
- **何时重新考虑**：合规要求出现。

### 决策 7：守卫是三相 hook 管线的唯一幸存者，收敛为一个 `review` 接缝

- **备选**：`pre-llm` / `post-llm` / `post-observation` 三相 hook 管线（被放弃，见 context 的技术方案决策 8）。
- **为什么选它**：需要拦动作的位置只有一个——解析出动作之后、执行之前；三道闸与阈值的产品口径同 spec §4.8，顺序与实现见 [ReAct 循环](../react-loop/tech.md) 决策 5。
- **何时重新考虑**：同 context 决策 1。

### 决策 8：工具 schema 准则——扁平、≤ 5 个参数、不嵌套

- **备选**：自由设计参数结构。
- **为什么选它**：模型填嵌套结构的出错率高，扁平参数校验失败率低；固定段也更短。
- **何时重新考虑**：无。

## 3. 代码地图

| 位置                                                                  | 职责                                                                                      |
| --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `src/shared/constants/tool-presets.ts`                                | 组、预设、`groupMode()`：预设 → 组的呈现方式；`internal` 恒 off                           |
| `src/server/modules/agent/application/service/agent.service.ts`       | `prefix()`：渲染 `[规则段, 固定段]` 并缓存；`formatToolRoster` / `formatSkillRoster` 目录 |
| `src/server/modules/agent/application/service/react-loop.ts`          | 主循环：解析、守卫接缝、批调度、`commit`                                                  |
| `src/server/modules/agent/domain/model/hook.ts`、`application/hooks/` | 守卫接缝与三个守卫实现                                                                    |
| `src/server/modules/agent/domain/model/tool-call.entity.ts`           | `ToolCall`：执行、事件、失败分类                                                          |
| `src/server/modules/agent/domain/model/tool-output-pipeline.ts`       | observe → digest → report                                                                 |
| `src/server/modules/agent/domain/offload/offload-stub.ts`             | 超限产出落盘与桩                                                                          |
| `src/server/modules/agent/implementations/tools/*/`                   | 19 个工具实现，`config.ts` 声明 `kind`、`group`、schema                                   |
| `src/server/modules/agent/implementations/tools/Load/`                | `load`：句柄校验、回长度                                                                  |
| `src/server/modules/agent/implementations/tools/Bash/classifier.ts`   | 命令分类器：只读白名单、flag 黑名单、敏感路径、子树包含、管道逐段、变量折中               |
| `src/server/modules/agent/implementations/tools/CallSubagents/`       | 派生子 agent、越级上报登记                                                                |
| `src/server/modules/agent/infrastructure/authorization.provider.ts`   | 授权门：模式短路 → grants 命中 → `ask_user`；`grants.json` 读写                           |
| `src/server/modules/agent/implementations/skills/*/skill.md`          | 技能正文，front matter 的 `group` 决定开闭                                                |

**约定**：新工具必须声明 `kind` 与 `group`，并入某个预设才有机会可见；`untrusted` 产出的标签在桩里保持平衡；`tool_progress` 预览至多 8KB；`digest` 失败统一带 `failed: true`。

## 4. 数据模型

**工具声明**（`ToolConfig`）

| 字段                         | 类型                | 说明                                                                |
| ---------------------------- | ------------------- | ------------------------------------------------------------------- |
| name / description           | string              |                                                                     |
| kind                         | `'read' \| 'write'` | 读可并发，写是栅栏                                                  |
| group                        | string              | `control` / `core` / `documents` / `voice` / `general` / `internal` |
| inputSchema? / outputSchema? | JSON schema         |                                                                     |
| untrustedOutput?             | boolean             | 产出需包标签                                                        |

**组 → 工具 id 与读写属性**（成员的业务口径见 spec §4.2）

- control：`response_user`（写）、`ask_user`（写）、`load`（读）、`call_subagents`（写）
- core：`bash`（写）、`tasks`（写）、`read_file`（读）、`write_file`（写）、`edit_file`（写）、`web_fetch`（读）、`links_extract`（读）
- documents：`pdf_extract`（读）、`document_store`（写）、`document_search`（读）、`document_metadata_extract`（读）
- voice：`text_to_speech`（写）、`speech_to_text`（写）
- internal：`content_chunk`（读）、`embedding_generate`（读）

**conversation_events 中属于本功能的行**：`tool_result`（Observation 或桩 + `tool` 名 + digest）；`resource { handle }`（只记句柄）。流上的 `tool_call` / `tool_progress` / `tool_result` 不落库。

**grants.json**（`<workDir>/.langvis/grants.json`）：字符串数组，元素为已授权的路径键；经 `store.readSection(workDir, 'grants')` 读写。

**命令分类器**（`Bash/classifier.ts` 的 `classifyBashCommand(command, workDir)`，工具侧判定——auth 层对 workDir 一无所知）：`safe` 直放不调 auth；`sensitive` 整条一次 `ensureApproved('exec-cmd')`。

| 判定                    | 规则                                                                                                                                                                                                                                                                            |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| safe（直放）            | 命令在只读白名单内（`rg`、`grep`、`cat`、`head`、`ls`、`find`、`wc`、`stat`、`tree`、`which`、`pwd`、`date`、`printenv`……）且不带写副作用 flag（如 `find -exec`、`git branch -d/-m/-u`）；路径解析到绝对路径后落在工作目录子树内（`~` 先展开，不展开会误判 safe）；不碰敏感路径 |
| 管道与变量              | 管道与 `&&` / `\|\|` / `;` 逐段判定，任一段 sensitive 整条 sensitive；`$PWD` / `$HOME` 可静态求值则代入后照常判路径，良性非路径变量免路径检查                                                                                                                                   |
| 其余问审批（sensitive） | 敏感路径（`.env*`、`*credentials*`、`id_rsa` 等私钥、`*.pem`、`*.key`、`secrets/` 目录）；未引号的 shell 元字符（`\| & ; ( ) < >`、反引号、反斜杠、换行）；未知变量                                                                                                             |

**后台任务**：`bash { background: true }` 注册即返回 taskId；未读输出进入下一个作业的 trailer。注册表是进程内存（`BackgroundTaskRegistry` 的 `Map`）——多实例下实例 A 起的任务实例 B 看不到，未读输出也只在 A（§9）。

## 5. 核心流程

主循环每个 tick 的顺序固定：投影视图 → 调模型 → 追加一行回答 → 解析 → 守卫 → 执行 → 追加结果行。工具需要人确认或要向人提问时，中途拐去 hitl 的技术方案。

### T1 解析与守卫——模型这一步的回复已经收完；先把回复原文落库，再解析出动作，交给守卫决定执不执行

```mermaid
sequenceDiagram
    autonumber
    participant LLM as 模型服务商
    participant ReactLoop as ReactLoop<br/>主循环
    participant Runner as JobRunner
    participant PG as Postgres<br/>conversation_events
    participant Guard as LoopGuards<br/>三个守卫

    LLM-->>ReactLoop: 流式返回：tool_call 信封
    ReactLoop->>ReactLoop: commit：日志镜像追加 assistant_output 行
    ReactLoop--)Runner: round 工件（经 AgentRunExecutor 透传）
    Runner->>PG: INSERT assistant_output
    Runner->>ReactLoop: 拉取下一个事件
    ReactLoop->>ReactLoop: parseResponse：解出工具名与入参
    alt 信封解析不了，或控制工具和别的调用写在同一次响应里
        ReactLoop->>ReactLoop: commit：tool_result 行「Error parsing response」
        Note over ReactLoop: 不经守卫、不执行工具，直接进下一个 tick
    else 解析成功
        ReactLoop->>Guard: review：动作已解析、尚未执行
        Note over Guard: 依次过三道闸<br/>累计 token 超预算、原地打转、步数到上限
        alt 某道闸拦下
            Guard--)Runner: text_chunk（代模型回答一句，经主循环与执行器透传）
            Guard->>ReactLoop: 追加一行 response_user 信封，抛 StopLoop
            Note over ReactLoop: 本轮到此结束，作业正常完成
        else 放行
            Guard-->>ReactLoop: 继续，进入执行
        end
    end
```

要点：三道闸、作业共享用量池、回答不被拦的口径同 spec §4.8；空响应不走守卫同 spec §4.3。顺序与实现见 [ReAct 循环](../react-loop/tech.md) 决策 5，空响应的判定见其决策 6。

### T2 执行——以 `bash` 为例，命令被判为安全、不需要人确认

```mermaid
sequenceDiagram
    autonumber
    participant Exec as AgentRunExecutor
    participant Call as ToolCall
    participant Pipe as ToolOutputPipeline
    participant Tool as bash
    participant Runner as JobRunner<br/>→ 作业流 → SSE → CLI

    Exec->>Exec: 工具集里要有它，再从容器里取出工具
    Note over Exec: 预设关掉的、编造的名字 → 抛错，整个作业失败
    Exec->>Call: new ToolCall(tc_…) → execute()
    Call--)Runner: tool_call（callId、工具名、入参）
    Call->>Pipe: report：收口，包住工具自己的事件流
    Pipe->>Tool: call（入参先按 schema 校验）
    alt 正常返回
        Tool->>Tool: 起子进程，边跑边收输出
        Tool--)Runner: tool_progress（stdout / stderr 预览，至多 8KB）
        Tool-->>Pipe: { exitCode, stdout, stderr }
        Pipe-->>Call: 产出，工具事件原样透出
    else 抛错
        Tool--xPipe: 入参不合法、授权被拒、命令起不来…
        Pipe-->>Call: 异常上抛
        Note over Call: 记为 failed，流出 tool_error（错误信息、分类码、失败类别 category）
    end
    Call->>Pipe: digest：结构化摘要
    Pipe-->>Call: { cmd, exitCode }（失败时带 failed: true）
    Call-->>Exec: { observation, status, output, digest }
```

要点：工具抛错不终止本轮（口径同 spec §4.3，机制见 [ReAct 循环](../react-loop/tech.md) §5.2）。`bash` 的后台模式注册即返回，未读输出随下一个作业垫在视图末尾。

### T3 产出限流——工具正常返回之后，产出在写进上下文之前先过一道上限

```mermaid
sequenceDiagram
    autonumber
    participant Call as ToolCall
    participant Pipe as ToolOutputPipeline<br/>observe
    participant Disk as 落盘文件<br/>.langvis/offload/…
    participant Runner as JobRunner<br/>→ 作业流 → SSE → CLI

    Call->>Pipe: observe(工具名、入参、产出)
    Pipe->>Pipe: 转成文本；untrusted 的包一层标签
    alt 不超过写入上限（窗口的约 4%，夹在 600–12k token，按粗估 token 判）
        Pipe-->>Call: 原文
    else 超过
        Pipe->>Disk: 全文写成文件，文件名带工具与动作
        Disk-->>Pipe: 路径
        Pipe-->>Call: 桩：预览（长度随窗口）+ 路径 + 回查指引
    end
    Call--)Runner: tool_result（带全文，终端看到的是这个）
    Call->>Call: observation 定稿：模型看到的是原文或桩
    Note over Disk: 大内容从一开始就不进上下文<br/>要细节时模型自己 rg / sed 回查
```

要点：上限随模型窗口推导（`contextBudget`）——8k 窗口下一条中文产出约 550 字就被落盘，1M 窗口到约 1.1 万字；`context.toolOutputCap` 给了字符上限则按字符判。模型看到的和用户看到的不一样：流上带全文，进上下文的可能是桩。回查指引写在桩里：`rg -n "<关键字>" -C3 <文件>`、`sed -n "<范围>" <文件>`，并叮嘱不要整读。

### T4 结果回灌——一次工具执行结束，主循环把它落成日志里的一行；模型下一个 tick 看到的就是这一行

```mermaid
sequenceDiagram
    autonumber
    participant LLM as 模型服务商
    participant Proj as RunContextProjector
    participant ReactLoop as ReactLoop<br/>主循环
    participant Runner as JobRunner
    participant PG as Postgres<br/>conversation_events

    ReactLoop->>ReactLoop: resultRow：决定这一行落成什么
    alt 普通工具
        ReactLoop->>ReactLoop: commit：tool_result 行（Observation + 摘要）
    else load 首次取回一份资源
        ReactLoop->>ReactLoop: commit：resource 行（只记句柄，不存正文）
    else load 重复加载
        ReactLoop->>ReactLoop: commit：tool_result 行（一句「已加载」，不落新行）
    end
    ReactLoop--)Runner: 吐出工件 observation / resource
    Runner->>PG: INSERT tool_result / resource
    Note over Runner,PG: 落库工件不进流
    Runner->>ReactLoop: 拉取下一个事件：主循环进入下一个 tick
    ReactLoop->>Proj: project(ctx)
    Proj->>Proj: 新的一行渲染成一条 user 消息<br/>resource 行按句柄现取正文
    Proj-->>ReactLoop: 视图
    ReactLoop->>LLM: chat（视图）
```

要点：主循环吐出工件就停在那里，等运行器落库、再来拉取，才进入下一个 tick。普通工具：模型看到「Observation: …」，可能只是桩；行上带着工具名与结构化摘要，压缩时执行账本的原料就是它。`load` 的正文不随日志走——这一轮还在最近两轮里时正文原位出现在视图里，这一轮变老或被压缩覆盖后迁入保留区。

### T5 一批调用的调度——模型可以在一次响应里写多个 `<tool_call>`；按发射序过批，连续的读工具并发，写工具是栅栏

```mermaid
sequenceDiagram
    autonumber
    participant LLM as 模型服务商
    participant ReactLoop as ReactLoop<br/>主循环
    participant A as ToolCall<br/>read_file a.ts
    participant B as ToolCall<br/>read_file b.ts
    participant C as ToolCall<br/>bash
    participant Runner as JobRunner<br/>→ 作业流 → SSE → CLI

    LLM-->>ReactLoop: 一次响应三个 tool_call：read_file、read_file、bash
    ReactLoop->>ReactLoop: 落库、解析出三个动作、整批交给守卫
    par 连续的读工具并发
        ReactLoop->>A: runTool
        A--)Runner: tool_call / tool_result
        A-->>ReactLoop: 结果
    and
        ReactLoop->>B: runTool
        B--)Runner: tool_call / tool_result
        B-->>ReactLoop: 结果
    end
    Note over ReactLoop,B: 两条流的事件实时交织，结果按发射序收齐
    ReactLoop->>C: runTool（写工具是栅栏：等读批排干后独自执行）
    C--)Runner: tool_call / tool_progress / tool_result
    C-->>ReactLoop: 结果
    ReactLoop->>ReactLoop: 三行 Observation 按发射序追加
```

要点：读工具是无副作用的，写工具改变状态，所以独自执行。`response_user`、`ask_user`、`load`、`call_subagents` 是控制工具，必须是一次响应里唯一的动作。

**上下文构成与缓存账**（规则归 context 的技术方案）：`[规则段][固定段]` 会话内不变；加载的那一步正文原位出现在视图末尾，那一轮变老或被压缩覆盖时迁入保留区——与"前前轮降为问答"同一时刻发生，本来就要重新编码。有界改写共三处：压缩落下 summary、轮次边界前前轮降为问答、加载的正文迁入保留区。

## 6. 异步与定时任务

| 任务                                 | 触发             | 幂等键                     | 重试                       | 死信                                              |
| ------------------------------------ | ---------------- | -------------------------- | -------------------------- | ------------------------------------------------- |
| 后台命令 `bash { background: true }` | 模型调用         | taskId                     | 无                         | 未读输出进下一个作业的 trailer；`tasks kill` 终止 |
| 子 agent                             | `call_subagents` | 父调用 id + 序号           | 无——失败按 allSettled 汇总 | 父 run 取消 → 子 run 跟着取消                     |
| 越级上报登记                         | 子 run 提问      | `requestId = 父调用#子run` | —                          | `call_subagents` 结束时释放全部登记               |

## 7. 非功能性设计

**一致性与并发**：读并发只对无副作用的读工具开放；写工具与控制工具独占；同一批内结果按发射序收齐再追加，日志顺序与模型看到的顺序一致。

**性能**：固定段按内容缓存（`WeakMap<Prompt>` 与 `${preset}:${exclude}`）；保留区预算 `max(2000, min(0.1 × contextSize, 12000))` token；`digest` 与 `tool_progress` 预览（≤ 8KB）控制流上的事件体积。

**安全**：`read_file` 限定工作区内；`write_file` / `edit_file` 走 `edit-path` 授权；`exec-cmd` 每次确认（`default` 模式）；`untrustedOutput` 包标签；预设关闭或编造的工具名直接让作业失败而不是静默忽略。

**可用性**：单个工具失败只影响该步；守卫拦下是正常完成而非失败。

## 8. 测试范围

- **必须覆盖**（已有）：

| 场景 / 规则                                                         | 测试                                                                                                                                                                                                                                                                                   |
| ------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 预设与固定段                                                        | `tests/server/modules/agent/application/service/agent.service.test.ts`                                                                                                                                                                                                                 |
| 调度与信封（读并发 / 写栅栏、控制工具独占、加载记录落行、摘要落库） | `tests/server/modules/agent/application/service/react-loop.test.ts`                                                                                                                                                                                                                    |
| 加载器                                                              | `tests/server/modules/agent/implementations/tools/Load/index.test.ts`                                                                                                                                                                                                                  |
| 保留区                                                              | `tests/server/shared/context/view.test.ts`、`tests/server/modules/agent/application/service/run-context-projector.test.ts`                                                                                                                                                             |
| 压缩执行账本                                                        | `tests/server/shared/compaction/ledger.test.ts`                                                                                                                                                                                                                                        |
| 产出管线                                                            | `tests/server/modules/agent/domain/model/tool-output-pipeline.test.ts`                                                                                                                                                                                                                 |
| 越级上报路由                                                        | `tests/server/modules/agent/implementations/tools/CallSubagents/index.test.ts`、`tests/server/modules/agent/application/service/agent-run-executor.launch.test.ts`、`tests/server/modules/job/application/job-control.test.ts`、`tests/server/controller/HumanInputController.test.ts` |
| 全链路（真 PG + Redis + 假上游）                                    | `tests/e2e/context.test.ts`                                                                                                                                                                                                                                                            |

- **不测与原因**：工具内容质量（模型是否选对工具）——属评测范畴。

## 9. 风险与待确认

- **内容审查接入点空置**：管线留了位置，但没有任何实现；工具产出直通模型。
- **`grants.json` 以工作目录为真相源**：换目录或清理工作区会丢授权，用户会被重新问一遍——可接受，但没有提示。
- **后台任务输出只进下一个作业的 trailer**：当前作业内看不到后台任务的后续输出，只能靠 `tasks wait`。
- **`auto` 模式放得太少**（待办）：项目内的构建 / 测试命令（`pnpm test`、`make`）仍每次确认（三档口径见 [人机协同](../hitl/spec.md)）。负责人意向：auto 应放更多。
- **后台任务注册表是进程内存**（待办）：多实例部署下应共享（Redis 或落库），让任何实例都能 list / wait / kill。
