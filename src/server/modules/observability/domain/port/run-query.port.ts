import type {
  RequestTraceRow,
  RunCompaction,
  RunModelCall,
  RunRecord,
  RunStep,
  RunToolCall,
} from '@/shared/types/observability';

/** 读侧的过滤：全部可选；时间为左闭右开。 */
export interface RunFilters {
  conversationId?: string | null;
  turnId?: string | null;
  traceId?: string | null;
  rootJobId?: string | null;
  status?: string | null;
  modelId?: string | null;
  source?: string | null;
  preset?: string | null;
  workdirType?: string | null;
  serviceVersion?: string | null;
  from?: Date | null;
  to?: Date | null;
}

export interface StatsFilters {
  modelId?: string | null;
  preset?: string | null;
  source?: string | null;
  workdirType?: string | null;
  serviceVersion?: string | null;
  conversationId?: string | null;
  rootJobId?: string | null;
}

/** 链路行附带它名下的运行数。 */
export type TraceWithRuns = RequestTraceRow & { runs: number };

export interface JobLink {
  id: string;
  turnId: string;
  attempt: number;
  status: string;
  reason: string | null;
  errorCode: string | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  ttftMs: number | null;
}

/** 读侧：所有查询都带 userId——命中为空就是不存在，归属校验在 SQL 里。 */
export interface RunQueryPort {
  listRuns(
    userId: string,
    filters: RunFilters,
    page: number,
    pageSize: number,
  ): Promise<{ rows: RunRecord[]; total: number }>;

  /** 直接子运行数（列表摘要用），一次查询。 */
  countChildren(runIds: string[]): Promise<Map<string, number>>;

  getRun(userId: string, runId: string): Promise<RunRecord | null>;

  stepsOf(runIds: string[]): Promise<RunStep[]>;
  modelCallsOf(runId: string): Promise<RunModelCall[]>;
  toolCallsOf(runId: string): Promise<RunToolCall[]>;
  compactionsOf(runId: string): Promise<RunCompaction[]>;
  childSummaries(parentRunId: string): Promise<RunRecord[]>;

  listTraces(
    userId: string,
    filters: RunFilters,
    page: number,
    pageSize: number,
  ): Promise<{ rows: TraceWithRuns[]; total: number }>;

  getTrace(userId: string, traceId: string): Promise<TraceWithRuns | null>;
  jobOf(jobId: string): Promise<JobLink | null>;
  runsByTrace(traceId: string): Promise<RunRecord[]>;

  /** 该追踪标识是否属于本人（日志条目查询的归属依据）。 */
  ownsTrace(userId: string, traceId: string): Promise<boolean>;

  /** 分组聚合：维度与指标都来自白名单，值走参数。 */
  stats(
    userId: string,
    metric: string,
    from: Date,
    to: Date,
    groupBy: string[],
    filters: StatsFilters,
  ): Promise<Record<string, unknown>[]>;

  /** 近 24 小时的终态、上游错误按码、排队等待分位（健康快照）。 */
  last24h(
    userId: string,
    from: Date,
  ): Promise<{
    terminal: Record<string, number>;
    upstreamErrors: Record<string, number>;
    queueWait: { p50: number; p95: number } | null;
  }>;
}
