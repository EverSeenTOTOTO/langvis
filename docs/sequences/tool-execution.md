# 工具执行

模型发出工具调用，到结果回灌给模型的下一步。主循环每个 tick 的顺序固定：
投影视图 → 调模型 → 追加一行回答 → 解析 → 守卫 → 执行 → 追加结果行。

五个功能点，各一张图：

[1 解析与守卫](#1-解析与守卫) → [2 执行](#2-执行) → [3 产出限流](#3-产出限流) →
[4 结果回灌](#4-结果回灌) → [5 一批调用的调度](#5-一批调用的调度)

工具需要人确认或要向人提问时，中途会拐去[等待用户输入](human-input.md)那条链路。

## 1 解析与守卫

模型这一步的回复已经收完。先把回复原文落库，再解析出动作，交给守卫决定执不执行。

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

- 守卫是唯一能拦动作的地方，顺序固定：累计 token 用量、卡死检测、步数上限。三道闸的阈值都在会话配置的 `guard` 里。
- 模型已经在回答的那一步（`response_user`）不会被拦。
- 空响应不走守卫：主循环直接回灌一句提示让模型重发；连续三次都空才判定模型故障。

## 2 执行

以 `bash` 为例，命令被判为安全、不需要人确认。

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
    Call->>Pipe: report：开 tool.call span，包住工具自己的事件流
    Pipe->>Tool: call（入参先按 schema 校验）
    alt 正常返回
        Tool->>Tool: 起子进程，边跑边收输出
        Tool--)Runner: tool_progress（stdout / stderr 预览，至多 8KB）
        Tool-->>Pipe: { exitCode, stdout, stderr }
        Pipe-->>Call: 产出，span 结束并记时延
    else 抛错
        Tool--xPipe: 入参不合法、授权被拒、命令起不来…
        Pipe-->>Call: 异常上抛
        Note over Call: 记为 failed，流出 tool_error（错误信息与分类码）
    end
    Call->>Pipe: digest：结构化摘要
    Pipe-->>Call: { cmd, exitCode }（失败时带 failed: true）
    Call-->>Exec: { observation, status, output, digest }
```

- 工具抛错不终止本轮：模型下一步看到的是一句「Error executing tool …」，自己纠正。
- 命令以非零码退出不算抛错，bash 照常返回，账本里记一次失败。
- `bash` 的后台模式注册即返回，未读输出随下一个作业垫在视图末尾。

## 3 产出限流

工具正常返回之后，产出在写进上下文之前先过一道上限。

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

- 上限随模型窗口推导（`contextBudget`）：8k 窗口下一条中文产出约 550 字就被落盘，1M 窗口到约 1.1 万字；`context.toolOutputCap` 给了字符上限则按字符判。
- 模型看到的和用户看到的不一样：流上带全文，进上下文的可能是桩。
- 回查指引写在桩里：`rg -n "<关键字>" -C3 <文件>`、`sed -n "<范围>" <文件>`，并叮嘱不要整读。

## 4 结果回灌

一次工具执行结束，主循环把它落成日志里的一行。模型下一个 tick 看到的就是这一行。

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

- 主循环吐出工件就停在那里，等运行器落库、再来拉取，才进入下一个 tick。
- 普通工具：模型看到「Observation: …」，可能只是桩。行上带着工具名与结构化摘要，压缩时执行账本的原料就是它。
- `load` 的正文不随日志走。这一轮还在最近两轮里时正文原位出现在视图里；这一轮变老或被压缩覆盖后迁入保留区。

## 5 一批调用的调度

模型可以在一次响应里写多个 `<tool_call>`。按发射序过批：连续的读工具并发，写工具是栅栏。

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

- 读工具是无副作用的（`read_file`、`web_fetch`…），写工具改变状态，所以独自执行。
- `response_user`、`ask_user`、`load`、`call_subagents` 是控制工具，必须是一次响应里唯一的动作，所有子任务放进同一次 `call_subagents`。
