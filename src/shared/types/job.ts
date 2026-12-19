import type { MessageAttachment } from './entities';

// 生成作业:一次 turn 的 assistant 侧生成。状态机不可逆:pending → running → completed|failed|interrupted|cancelled。
// interrupted=基础设施中断(可重试),failed=确定性失败;重试=同 turn 的新 attempt。排队消息不算历史,认领时才入日志。

export type JobStatus =
  | 'pending'
  | 'running'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'cancelled';

export type JobTerminalStatus = Exclude<JobStatus, 'pending' | 'running'>;

/** 作业携带的用户消息:排队期间只活在作业表里,轮到它(认领)时才写入事件日志。 */
export interface JobPayload {
  content: string;
  attachments?: MessageAttachment[] | null;
  files?: string | null;
}

export interface Job {
  id: string;
  conversationId: string;
  /** turn 锚 = user_input 事件 id(认领时才落日志,故与事件表无外键)。 */
  turnId: string;
  /** 排队的用户消息;重试 attempt 为 null(该 turn 已在日志里)。 */
  payload: JobPayload | null;
  attempt: number;
  status: JobStatus;
  reason: string | null;
  /** 持有该作业的实例 id(仅 running 期间有意义)。 */
  owner: string | null;
  leaseExpiresAt: Date | null;
  cancelRequested: boolean;
  /** 客户端幂等键(同会话同键只生成一次)。 */
  clientRequestId: string | null;
  ttftMs: number | null;
  /** 创建它的请求的追踪标识（可观测性基线 §5.2）；非请求路径建的作业为空。 */
  traceId: string | null;
  /** 上游响应 id(attempt 至多派发一次的对账凭据)。 */
  upstreamResponseId: string | null;
  errorCode: string | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
}
