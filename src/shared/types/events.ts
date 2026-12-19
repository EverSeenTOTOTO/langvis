// RunEvent 领域事实、EnrichedEvent 富化元数据、StreamFrame 传输帧。

import type { JobStatus } from './job';
import type { ToolFailureCategory, UsageTotals } from './observability';
import type { ToolDigest } from './conversation-event';

// ─── 领域事件 ───

// 错误分类码——error/tool_error 事件的可选分类，客户端据此映射文案与重试提示。 稳定契约：新增只追加不重命名。
export type RunErrorCode =
  | 'rate_limited'
  | 'auth'
  | 'provider'
  | 'timeout'
  | 'context_overflow'
  | 'parse'
  | 'internal';

/** 基础设施造成的错：作业落「中断」而不是「失败」，可重试——作业运行器与运行记录器共用这一份口径。 */
export const INFRA_ERROR_CODES: ReadonlySet<RunErrorCode> =
  new Set<RunErrorCode>(['provider', 'timeout', 'rate_limited']);

// Agent 运行过程中的全部事实。 纯业务语义，不含传输/执行元数据。
export type RunEvent =
  | { type: 'start' }
  | { type: 'text_chunk'; content: string }
  | { type: 'thought'; content: string }
  | {
      type: 'tool_call';
      callId: string;
      toolName: string;
      toolArgs: Record<string, unknown>;
    }
  | { type: 'tool_progress'; callId: string; data: unknown }
  | {
      type: 'tool_result';
      callId: string;
      toolName: string;
      output: unknown;
    }
  | {
      type: 'tool_error';
      callId: string;
      toolName: string;
      error: string;
      code?: RunErrorCode;
      /** 失败类别：参数不合法 / 执行失败 / 超时 / 被拒 / 被取消——运行记录按它聚合。 */
      category?: ToolFailureCategory;
    }
  | { type: 'final' }
  | { type: 'cancelled'; reason: string }
  | { type: 'error'; error: string; code?: RunErrorCode }
  | { type: 'audio'; filePath: string; voice?: string }
  | { type: 'loop_usage'; used: number; total: number }
  // 落库工件：round/observation/compact 由作业运行器直接消费并写事件日志（内容与 text_chunk/工具事件重复），
  // 不进作业流——观众只从流上看增量，从快照上看已落库的事实。
  | { type: 'round'; content: string; responseId?: string }
  // tool = 产出该结果的工具名；digest = 结构化摘要（执行账本的原料）。
  | { type: 'observation'; content: string; tool?: string; digest?: ToolDigest }
  // 加载记录落库（引擎已把 resource 行追加进日志镜像，运行器照常持久化）。
  | { type: 'resource'; handle: string }
  // 压缩产出的 summary 行落库（引擎已把它追加进日志镜像，运行器照常持久化）。
  | {
      type: 'compact';
      content: string;
      cut: number;
      archivePath?: string;
    }
  // 基础设施中断(worker 死亡由看门狗补发/租约丢失/上游首片后断):终态,可重试。必为流上最后一条。
  | { type: 'interrupted'; reason: string }
  // 上游透明重试的可见信号：这次请求尚无产出就瞬时失败，传输层正退避重发（非终态，不中断生成）。
  | {
      type: 'upstream_retry';
      attempt: number;
      max: number;
      code: string;
      delayMs: number;
    }
  // 上下文压缩的可见信号：视图刚被一条 summary 行替换（历史太大 / 本轮太长）。
  | {
      type: 'context_compacted';
      scope: 'conversation' | 'turn';
      beforeTokens: number;
      afterTokens: number;
    };

/** 落库工件:引擎追加进日志镜像后由作业运行器持久化,不进内存事件流、不下发——执行器与运行器共用这一份名单。 */
export const PERSISTED_EVENT_TYPES: ReadonlySet<RunEvent['type']> = new Set<
  RunEvent['type']
>(['round', 'observation', 'resource', 'compact']);

// ─── 应用层富化 ───

// RunEvent + 执行元数据。 AgentRun 在推送时注入 runId / at。
export type EnrichedEvent = RunEvent & {
  runId: string;
  at: number;
  /** 流条目序号(Redis Stream 条目 id,单调)——经流读出时填充,客户端回传作续传游标。 */
  seq?: string;
};

// ─── 传输帧 ───

// SSE 传输帧:connected 握手;job 作业生命周期;run_events 增量(带流序号 seq,客户端回传作续传游标);
// resync 请客户端重拉快照;queued/usage 为控制帧。
export type StreamFrame =
  | { type: 'connected' }
  | { type: 'queued'; content: string; assistantMessageId: string }
  | {
      type: 'run_events';
      messageId: string;
      runId: string;
      events: EnrichedEvent[];
    }
  // 上下文用量控制帧：conversation_usage 是会话层基线（全员可见，conv 自算直发），runUsage 是最近作业运行的用量（含子运行）；
  // loop_usage 是 per-run 事实（见 RunEvent），conv 桥接时翻译为此控制帧下发（不带 at/messageId）。
  | {
      type: 'conversation_usage';
      used: number;
      total: number;
      runUsage?: UsageTotals;
    }
  | { type: 'loop_usage'; runId: string; used: number; total: number }
  // 作业生命周期帧:挂载时报告活跃/刚结束的作业,新作业开始时通知(客户端据此开新的在途条目)。
  | {
      type: 'job';
      jobId: string;
      turnId: string;
      status: JobStatus;
      attempt: number;
      reason?: string;
    }
  // 无法按游标续传(流已过期/游标低于流头/作业记录不可寻)——客户端重拉快照并整屏重绘。
  | { type: 'resync'; reason: string }
  // 服务端回收空闲连接(长时间没有在途作业):连接就此结束,客户端转为低频轮询,有作业时再挂流。
  | { type: 'idle_close' };
