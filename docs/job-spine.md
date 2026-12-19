# 生成 = 持久作业(作业脊柱)

一次生成(一个 **job**)是服务端的持久事实,**与任何连接无关**。HTTP 负责入队/取消/重试,
SSE 只是一个可挂载、可卸载的**视图**:断了就带游标重连,重连到任意一台实例都能接着看。

## 分工

| 模块            | 拥有                                                                  | 不管                   |
| --------------- | --------------------------------------------------------------------- | ---------------------- |
| `conversation/` | 会话、事件日志(历史)、`jobs` 记录;turn 的建立/认领/重试/取消/终态事务 | 怎么执行、怎么传输     |
| `agent/`        | 纯引擎(AgentRun + 工具 + hooks),经 `AGENT_ENGINE` 端口对外            | 持久化、传输、会话簿记 |
| `job/`          | 调度、运行、看门狗、控制面(取消/HITL)、流端点、指标                   | 业务规则               |

依赖方向:`job → conversation, agent`;`conversation` 不依赖 `agent`/`job`;`agent` 不依赖 `conversation`。

## 存储:两张事实表 + 一条易失流

| 存储                            | 角色                                                                                  |
| ------------------------------- | ------------------------------------------------------------------------------------- |
| `conversation_events`(Postgres) | **历史**,append-only。消息气泡、LLM 上下文、压缩、用量全是它的读时投影                |
| `jobs`(Postgres)                | 作业记录:状态机、归属(租约)、attempt、幂等键、排队中的用户消息(`payload`)             |
| `job:{id}:events`(Redis Stream) | 在途作业的**可续传视图**。条目 id 即 `seq`(单调);终态后 24h 过期。事实源仍是 Postgres |

丢 Redis 只影响在途作业的可续传性(按 interrupted 处理),已落库的内容不受影响。

## 不变量

| #   | 不变量                    | 机制                                                                                        |
| --- | ------------------------- | ------------------------------------------------------------------------------------------- |
| I1  | 已完成内容永不丢          | 轮次事实实时落事件日志;终态时"终稿或半截 + 状态 + `turn_ended`"**单事务**入库               |
| I2  | 同一用户消息不重复        | `jobs(conversationId, clientRequestId)` 部分唯一索引;命中即返回既有 turn                    |
| I3  | 状态不可逆                | 一切迁移是带守卫的 `UPDATE … WHERE status = …`,0 行即拒绝;终态仅能来自 `running`            |
| I4  | 同一 attempt 至多重派一次 | 首片后不自动重试(首片前仅一层有界透明重试,见下文);记录上游 responseId;**重试 = 新 attempt** |
| I5  | 续传不丢不重              | 客户端回传最后处理到的 `seq`;游标早于流头/流已过期 → `resync`                               |
| I6  | 无永久脏流                | 流 `MAXLEN ~20000` + 终态后 `EXPIRE`;看门狗把租约过期的 `running` 收敛                      |
| I7  | 快照与流不重叠            | 进行中 turn 的 assistant 侧只走流;快照里只有已终态内容 + 在途 user 气泡 + 排队 user 气泡    |
| I8  | 日志严格按轮次连续        | 一个轮次的全部行(`user_input` → 产出 → `turn_ended`)在日志里相邻                            |

I8 是其余读侧逻辑(气泡投影、LLM 上下文、折叠、rewind)都按位置分组的前提,由此派生三条纪律:

- **排队中的消息不是历史**:发消息只建 `pending` 作业(消息存 `payload`),认领时才写 `user_input`。
- **只有最新轮次可重试,且会话里不能有活跃作业**:新 attempt 的产出追加在日志末尾,旧轮次原地重试会被排到后面的轮次之后。
- **rewind 清掉被删 turn 的作业行 + 尚未开始的排队作业**(同事务,同一把会话 advisory lock)。

## 状态机

```
pending ──▶ running ──▶ completed | failed | interrupted | cancelled
   │
   └───────────────────────────────▶ cancelled(取消排队)
```

终态不可再迁移。`interrupted` = 基础设施中断(上游首片后断、worker 死亡、租约丢失),`failed` = 确定性失败;
两者都可重试。

## 关键流程

**发消息** `POST /chat/start/:cid`:归属校验 → `@file` 展开 → 插入 `pending` 作业(载荷即消息内容)→ 立即返回
`{ messageId(= turnId, 预先分配), jobId }`。前一个作业还在跑就排队(客户端收 `queued` 帧)。

**认领**(`JobScheduler`,入队信号即时触发 + 1s 清扫兜底):`ConversationService.claimJob` 在**一个事务**里
取会话 advisory lock → `pending → running`(会话已有 running 则 0 行)→ 把排队的 `user_input` 按 turnId 写入日志。
多实例并发安全:认领本身是带守卫的原子更新,加上"每会话至多一个 running"的部分唯一索引。

**运行**(`JobRunner`):读出事件日志、现算会话环境 → 驱动 `AGENT_ENGINE.launch`(前缀只有 system prompt,
会话环境垫在视图末尾;视图与压缩都在引擎里,见 [context-compaction.md](context-compaction.md))→ 事件分流:落库工件
`round|observation|compact` 先落 Postgres 再继续(观众不会看到未落库的事实),其余事件 `XADD` 进流;
正文增量累计为半截文本。心跳 3s 续租到 now+10s,续租失败(0 行)= 租约已丢,立即停手。

**终态收尾**(单一函数 `finalize`):事务(作业状态 + 半截 + `turn_ended`)→ 发一帧 `conversation_usage` →
流上追加终态事件(**必为流上最后一条**)→ 设 TTL → 广播 `job_ended`。事务没过守卫(已被看门狗/取消收敛)就什么都不做。

**看门狗**(`JobWatchdog`,5s):租约过期的 `running` 原子收敛——带取消标记判 `cancelled`,否则 `interrupted`,
再补事件日志与流尾。

**控制面**(`JobControl`):取消/HITL 提交路由到持有作业的实例——本实例持有则直达引擎,否则经 Redis pub/sub
(`job:{id}:control`)通知;无人应答由看门狗按 `cancelRequested` 收敛。

**传输**(`JobStreamer`,`GET /chat/activate/:cid?sinceJob=&sinceSeq=`):每条 SSE 连接是独立观众,
从流回放 + 尾随(阻塞读)。挂上时有活跃作业 → 回放/续传;无活跃作业但游标指向刚结束的作业 → 补完尾巴;
游标失效 → `resync{reason}`(客户端重拉消息快照、整屏重画,在途作业随后从头回放)。
连接空闲(没有在途作业)超过 10 分钟 → 下发 `idle_close` 并结束,客户端转低频轮询,有作业或要发消息时再挂流。

## 上游透明重试

全链路只有一层自动重试(`infrastructure/llm/llm-retry.ts`);SDK 内部重试在 provider 里关闭,免得两层策略相乘。

- **透明的门槛**:这次请求在我们这边等于没发生过——流式调用尚无首片、非流式调用结果原子,重发不可能重复产出。
  首片之后的失败一律不重试:落 `interrupted`,由人 `/retry`(I4)。
- **只重试瞬时失败**:连接失败(请求没送到 / 被重置)、408、429、5xx,以及上游明说 `x-should-retry: true`。
  至多 3 次,退避 1s/2s/4s,遵守 `Retry-After` 但单次等待封顶 5s。
- **不重试**:超时、其余 4xx、`x-should-retry: false`、调用方已放弃。超时等多久只由 `LLM_REQUEST_TIMEOUT_MS`
  决定——它是"到响应头"的期限,不限制生成本身能跑多久(深度思考不受影响);重发只会把这笔钱再花一次。
- **可见**:每次重发先往作业流里放一条 `upstream_retry{attempt,max,code,delayMs}`(经 react-loop 透传,
  客户端可据此提示"上游重连 2/3"),再计指标 `langvis.llm.transparent_retries` 与一条带模型 / provider 的日志。

## 写代码前对一遍

- **校验归属**:输入**形状**检查(必填/类型/格式)在 DTO/schema 边界;依赖当前状态的**不变量**(归属、
  "运行中不能截断"、"只有最新轮次可重试")在应用服务方法 / 聚合 / 仓储的守卫 SQL 里,不散落在控制器。
- **用例要有归属**:一条规则如果换个入口(定时任务、别的用例)也成立,它就该是某个服务方法或仓储方法,
  而不是某条 HTTP 路径里的私有逻辑。
- **改状态只走带守卫的 UPDATE**,读返回值(0 行 = 已被别人处理),不要先读后写。
- **动事件日志前想 I8**:任何"往日志中间插一行"或"给旧轮次追加产出"的做法都会破坏轮次连续。
- **新增终态路径**(新的收敛方式)必须同时做三件事:状态迁移、事件日志(半截 + `turn_ended`)、流尾的终态事件。
- **不要再加自动重试层**:SDK 内部重试已关;超时与首片后的失败只能落 `interrupted` 交给人。

## 故障测试映射

| 场景                        | 测试                                                                                                            |
| --------------------------- | --------------------------------------------------------------------------------------------------------------- |
| 生成中途 `kill -9`          | `tests/multi/job-spine.test.ts`(幸存实例看门狗收敛,半截保留,`/retry` 可用)                                      |
| 断网后重连,不丢不重         | `tests/e2e/jobs.flow.test.ts`(带 `sinceSeq` 重连,事件并集无重无漏)                                              |
| 重连到另一实例              | `tests/multi/job-spine.test.ts`(A 跑作业,B 挂流/取消)                                                           |
| 连发多条 / 重复发送         | `tests/e2e/jobs.flow.test.ts`(FIFO 排队;同 `clientRequestId` 只一条)                                            |
| 上游挂死(不重发)/ 半截 JSON | `tests/e2e/jobs.upstream-faults.test.ts`(→ interrupted,进程不崩)                                                |
| 首片前上游 5xx              | `tests/e2e/jobs.upstream-faults.test.ts`(透明重试,`upstream_retry` 进流)                                        |
| 主动取消                    | `tests/e2e/jobs.flow.test.ts`(→ cancelled,重复取消幂等)                                                         |
| 越权(续传 / 查询 / 读历史)  | `tests/e2e/jobs.flow.test.ts`(他人会话一律 404)                                                                 |
| 越权读历史 / 替别人答表单   | `tests/server/controller/{ConversationController,HumanInputController}.test.ts`、`conversation.service.test.ts` |
| 状态机 / 认领 / 看门狗守卫  | `tests/e2e/jobs.repository.test.ts`(真库)                                                                       |
| 流端点连接语义              | `tests/server/modules/job/application/job-streamer.test.ts`                                                     |

`make test-e2e` / `make test-multi` 需要 PG + Redis;多实例用例会拉起真实的 server 子进程。

链路的时序图见 [sequences/](sequences/README.md):冷启动、重连、取消的各个时间点。
