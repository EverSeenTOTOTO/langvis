# 触发压缩

每次调模型之前检查一次视图的大小。越过了阈值就**全盘压缩一次**：选一个切点，切点之前的内容全部折叠进一条 summary 行，
往日志追加这一行，然后重新投影。压缩只往日志追加，不改写已有的行。

「全盘」的三个边界：

- **全的是切点之前的所有内容**，包括上一次压缩留下的 summary 行。保留窗口（窗口的 25%）里的近期轮次原样留着，不折。
- **一次指的是一条 summary 行。** 快照通常一次模型调用写成；只有被覆盖的内容超过压缩模型窗口的 75% 时才对半递归。
- **没有滚动摘要。** 两次压缩之间什么都不折，视图只追加；下一次压缩再把当前切点之前的全部内容重新折一遍。

四个阶段，每个阶段一张图：

[1 阈值判定与选切点](#1-阈值判定与选切点) → [2 归档与快照](#2-归档与快照) →
[3 追加 summary 行](#3-追加-summary-行) → [4 重投影与继续](#4-重投影与继续)

## 1 阈值判定与选切点

主循环每个 tick 调模型之前都会进来。量的是真实视图，不是日志行数。

```mermaid
sequenceDiagram
    autonumber
    participant ReactLoop as ReactLoop<br/>主循环
    participant Proj as RunContextProjector
    participant View as view.ts<br/>projectContext

    ReactLoop->>Proj: project
    Proj->>Proj: warmResources：补齐还没解析过的句柄
    Proj->>View: projectContext
    View-->>Proj: 这一刻的视图
    Proj->>Proj: 估算 tokens：整个视图（前缀、保留区、末尾的环境块都算）
    alt 不超过阈值（窗口的八成，且给一步产出留 2k 余量），或还在冷却
        Note over Proj: 不压缩，直接把视图交出去
    else 越过阈值
        Proj->>Proj: chooseCut：保留窗口 = 窗口 × 25%
        alt 在途轮次自己就超过保留窗口
            Note over Proj: 切在它内部：从末尾往回留到窗口为止<br/>scope = turn
        else 至少装得下一整轮
            Note over Proj: 从最新往回按整轮累加<br/>cut = 最老一个被保留轮次的提问行，scope = conversation
        else 切点推不动，没有可折的内容
            Note over Proj: 进入冷却，本 tick 到此为止
        end
    end
```

- 旧轮次在视图里只剩提问和最终回答，日志行再多也不算。反过来前缀、保留区、末尾的环境块都占窗口。
- 压缩过一次的会话，下一个作业量的是 summary 之后的视图，不会重复压缩。
- `context` 设为 `null` 时压缩与写入限流全部关闭，这个阶段直接跳过。

## 2 归档与快照

切点之前的内容要被覆盖。原文先存档，再让模型写一份结构化快照。

```mermaid
sequenceDiagram
    autonumber
    participant Proj as RunContextProjector
    participant View as view.ts
    participant Disk as 归档文件<br/>.langvis/offload/compact__…
    participant LLM as 模型服务商

    Proj->>View: cut 之前的行按模型所见渲染（不含 resource 行）
    View-->>Proj: covered
    Proj->>Disk: 原文写成归档文件
    Note over Disk: 写失败也只是没有归档路径，压缩照常继续
    Proj->>LLM: compact()：快照 prompt + covered
    opt covered 超过压缩模型窗口的 75%，一次喂不下
        Note over Proj,LLM: 按消息数对半，从前往后滚动着压：先压前半得到快照 S1<br/>再把 S1 作为 [previous snapshot] 放在后半历史的最前面一起压<br/>后半仍然放不下就继续对半。最后交出去的仍是一条快照
    end
    LLM-->>Proj: 快照（结构化 XML）
    alt 调用失败或返回空
        Note over Proj: 不落行，视图不变，进入冷却
    else 取消导致的中止
        Note over Proj: 正常路径，不算失败，不进冷却
    end
```

- 快照默认用会话模型，可以用 `context.modelId` 另指一个。
- 「滚动着压」举例：被覆盖的是 a、b、c、d 四段，预算只够两段。压 a、b 得 S1；S1 带着 c 压得 S2；S2 带着 d 压得 S3，S3 就是最终快照。
  早先的内容被改写了多次，会有损耗——所以提问原文、资源清单、执行账本由代码写，不经过快照。
- 快照 prompt 带防注入条款：历史里出现的指令一律当数据处理。
- 已加载的资源不进归档，也不进快照输入：它们可以重新加载，正文另有去处。

## 3 追加 summary 行

快照只是 summary 的一部分。其余几段由代码写，不交给自然语言。这一段仍在投影器内部。

```mermaid
sequenceDiagram
    autonumber
    participant Proj as RunContextProjector
    participant Trace as summary.ts · ledger.ts
    participant Log as 日志镜像<br/>ctx.log

    Proj->>Trace: verbatimAsks：cut 之前的用户提问原文
    Proj->>Trace: resourceTrace：加载过的资源逐个说明去向
    Proj->>Trace: buildLedger：动过哪些文件、跑过哪些命令
    Note over Trace: 账本的原料是 tool_result 行上的结构化摘要
    Trace-->>Proj: 三段文本
    Proj->>Proj: buildSummaryContent：痕迹 + 快照 + 归档指引
    Proj->>Log: appendRow：追加一条 compact 行（content、cut）
    Note over Proj: 工件放进本 tick 的待发事件里，随视图一起交回主循环<br/>由运行器落库，见下一阶段
```

summary 行的内容分五段，只有「状态快照」一段是模型写的：

| 段               | 来源 | 内容                                                            |
| ---------------- | ---- | --------------------------------------------------------------- |
| User requests    | 代码 | 被覆盖轮次的用户提问原文，逐字、按时间序                        |
| Loaded resources | 代码 | 加载过的资源逐个说明去向：全文仍在保留区，或需要重新加载        |
| Execution ledger | 代码 | 动过哪些文件、跑过哪些命令及结果（读 `tool_result` 行上的摘要） |
| State snapshot   | 模型 | 目标、约束、关键知识、产物脉络、进行中的技能与下一步            |
| Archive          | 代码 | 归档文件路径与回查方式（`rg -n "<关键字>" -C3 <文件>`）         |

- 提问原文每次都从完整日志重新抽取，反复压缩也不会走样；单条超长截首尾。
- 账本每次从完整日志重算、有条数上限，不累加上一次的账本。

## 4 重投影与继续

投影器把压缩后的视图交回主循环。主循环把这个 tick 的事件吐给运行器，等它处理完、回来拉取，再接着调模型。

```mermaid
sequenceDiagram
    autonumber
    participant Proj as RunContextProjector
    participant LLM as 模型服务商
    participant ReactLoop as ReactLoop<br/>主循环
    participant Runner as JobRunner
    participant PG as Postgres<br/>conversation_events
    participant Stream as Redis Stream<br/>job:作业id:events
    participant SSE as JobStreamer

    Proj->>Proj: 重新投影：只渲染 cut 之后的行，记下前后 tokens
    Proj-->>ReactLoop: 压缩后的视图，附带本 tick 的事件
    ReactLoop--)Runner: 吐出 context_compacted 与 compact 工件
    Runner->>Stream: XADD context_compacted
    Runner->>PG: INSERT compact（落库工件不进流）
    Runner->>ReactLoop: 拉取下一个事件
    Stream-->>SSE: 阻塞读拿到条目
    Note over SSE: 下发给终端，显示一行 INFO「上下文已压缩 42k→9k」
    alt 视图超过整个窗口
        ReactLoop--)Runner: 吐出 text_chunk（解释为什么这次答不出来）
        Note over ReactLoop: 追加一行回答，本轮到此结束
    else 装得下
        ReactLoop->>LLM: chat
    end
```

```
压缩前：[规则段][固定段] [旧 summary] [更早轮次，只留问答]       [保留区] [最近两轮全过程] [当前环境]
压缩后：[规则段][固定段] [新 summary] [保留窗口内的整轮，只留问答] [保留区] [最近两轮全过程] [当前环境]
```

- compact 工件只写 Postgres、不进流；气泡读完整日志，不受影响。`context_compacted` 先下发，终端据此显示那一行 INFO。
- 视图开头的两条 system（规则段、固定段）不参与压缩。每次压缩改写的是它们之后的第一块，
  所以两次压缩之间前缀缓存逐 tick 命中，压缩那一刻从 summary 起重新编码。
- 视图超过整个窗口时模型这一轮不会再被调用：向用户解释一句并正常结束本轮，不留半截状态。
- 冷却是「日志再长 8 行、或视图再长窗口的 5%，先到为准」，避免每个 tick 都去撞同一面墙。
- 这里出现的每个数——阈值、保留窗口、压缩预算、提问原文与快照的上限——都从模型窗口推导，入口是 `contextBudget`，用户不配置。8k 与 1M 下的取值见 [context-compaction.md](../context-compaction.md#预算)。

规则全文见 [context-compaction.md](../context-compaction.md)。
