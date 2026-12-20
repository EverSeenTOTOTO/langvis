import type {
  RequestTraceRow,
  RunCompaction,
  RunModelCall,
  RunRecord,
  RunStep,
  UsageTotals,
} from '@/shared/types/observability';
import type { RunToolCall } from '@/shared/entities/RunToolCall';

/** 写在业务事务之外：每个方法独立成句，失败由调用方（记录器）吞掉计数，绝不抛进循环。 */
export interface RunRecordRepositoryPort {
  insertRun(row: RunRecord): Promise<void>;

  /** 终态或看门狗收尾：仅 running → 目标状态（守卫 UPDATE），返回是否生效。 */
  updateRunIfRunning(id: string, patch: Partial<RunRecord>): Promise<boolean>;

  /** 刷写超时后补标 incomplete：不看状态（终态已写），排在写链尾。 */
  markIncomplete(id: string): Promise<void>;

  insertSteps(rows: RunStep[]): Promise<void>;

  insertModelCalls(rows: RunModelCall[]): Promise<void>;

  insertToolCalls(rows: RunToolCall[]): Promise<void>;

  insertCompactions(rows: RunCompaction[]): Promise<void>;

  /** 主键冲突即忽略（同一请求不会结束两次）。 */
  upsertRequestTrace(row: RequestTraceRow): Promise<void>;

  /** 回退（rewind）删作业时连带删掉它拉起的全部运行（含子运行）。 */
  deleteByRootJob(rootJobId: string): Promise<number>;

  /** 停在 running 超过阈值的老记录——记录丢失的唯一痕迹，进健康快照。 */
  countRunningOrphans(olderThan: Date): Promise<number>;

  /** 会话最近一个作业运行及其子运行的用量合计（终态后的 conversation_usage 帧）。 */
  latestJobRunUsage(conversationId: string): Promise<UsageTotals | null>;
}
