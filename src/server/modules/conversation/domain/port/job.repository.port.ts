import type { Job, JobTerminalStatus } from '@/shared/types/job';

export interface JobFinishFields {
  reason?: string | null;
  errorCode?: string | null;
  ttftMs?: number | null;
  tokens?: Record<string, number> | null;
  upstreamResponseId?: string | null;
}

// 作业记录仓储:状态机不可逆靠"带守卫的 UPDATE"落实——每个迁移方法返回是否生效(0 行即拒绝)。
export interface JobRepositoryPort {
  insert(job: Job): Promise<void>;

  findById(id: string): Promise<Job | null>;

  /** pending | running,createdAt 升序。 */
  findActiveByConversation(conversationId: string): Promise<Job[]>;

  /** 该 turn 的全部 attempt,attempt 升序。 */
  findByTurn(turnId: string): Promise<Job[]>;

  findByClientRequest(
    conversationId: string,
    clientRequestId: string,
  ): Promise<Job | null>;

  /** 可认领的 pending:最老优先,排除已有 running 作业的会话。 */
  findClaimable(limit: number): Promise<Job[]>;

  /** 原子认领 pending→running;会话已有 running 或已被他人认领 → null。 */
  claim(jobId: string, owner: string, leaseUntil: Date): Promise<Job | null>;

  /** 续租:仅 owner 本人且仍 running 时生效。false = 作业已被收敛/夺走,调用方必须停手。 */
  heartbeat(jobId: string, owner: string, leaseUntil: Date): Promise<boolean>;

  /** 取消会话的全部活跃作业:pending 立即转 cancelled(返回给调用方收尾),running 仅置标记。 */
  requestCancel(
    conversationId: string,
    reason: string,
  ): Promise<{ cancelled: Job[]; running: Job[] }>;

  /** 守卫终态迁移:仅 running → 终态(排队的取消走 requestCancel);已终态 → false。 */
  finish(
    jobId: string,
    status: JobTerminalStatus,
    fields?: JobFinishFields,
  ): Promise<boolean>;

  /** 看门狗:租约过期的 running 原子收敛——cancelRequested → cancelled,否则 interrupted。 */
  reclaimExpired(now: Date): Promise<Job[]>;

  /** rewind 收尾:被删 turn 的作业行,连同尚未开始的排队作业(FIFO 保证它们都在锚点之后)。 */
  deleteForRewind(conversationId: string, turnIds: string[]): Promise<number>;
}
