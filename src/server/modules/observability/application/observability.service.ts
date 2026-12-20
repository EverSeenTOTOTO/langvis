import { Inject, Injectable } from '@nestjs/common';
import { ValidationException } from '@/shared/dto/base';
import {
  HEALTH_PORT,
  type HealthPort,
} from '@/server/infrastructure/health/health.port';
import { loadObservabilityFlag } from '@/server/shared/observability-flag';
import { observabilityPolicy } from '@/server/shared/observability-policy';
import type {
  RunRecord,
  RunStep,
  UsageTotals,
} from '@/shared/types/observability';
import { LOG_READER, RUN_QUERY_PORT } from '../observability.di-tokens';
import { RunQueryRepository } from '../infrastructure/persistence/run-query.repository';
import type {
  LogEntry,
  LogQueryResult,
} from '../infrastructure/log-file.reader';
import type { RunFilters, RunQueryPort } from '../domain/port/run-query.port';
import { ProcessSampler } from '../infrastructure/process-sampler';

/** 列表里的运行摘要（接口契约 1.1）。 */
export interface RunSummary
  extends Omit<
    RunRecord,
    | 'promptTokens'
    | 'completionTokens'
    | 'cachedTokens'
    | 'estPromptTokens'
    | 'estCompletionTokens'
    | 'usageSource'
    | 'params'
    | 'budget'
  > {
  usage: UsageTotals;
  childRuns: number;
}

const toSummary = (row: RunRecord, childRuns: number): RunSummary => {
  const {
    promptTokens,
    completionTokens,
    cachedTokens,
    estPromptTokens,
    estCompletionTokens,
    usageSource,
    params: _params,
    budget: _budget,
    ...rest
  } = row;
  return {
    ...rest,
    usage: {
      promptTokens,
      completionTokens,
      cachedTokens,
      estPromptTokens,
      estCompletionTokens,
      source: usageSource,
    },
    childRuns,
  };
};

const parseTime = (value: string | null | undefined, fallback: Date): Date => {
  if (!value) return fallback;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? fallback : parsed;
};

/** 读侧：归属在 SQL 里校验（命中为空即不存在），聚合维度按白名单，日志条目按窗口扫文件。 */
@Injectable()
export class ObservabilityService {
  constructor(
    @Inject(RUN_QUERY_PORT) private readonly query: RunQueryPort,
    @Inject(HEALTH_PORT) private readonly healthPort: HealthPort,
    @Inject(LOG_READER) private readonly logs: LogFileReaderPort,
    @Inject(ProcessSampler) private readonly sampler: ProcessSampler,
  ) {}

  /** 运行列表的缺省窗口：最近 24 小时（在途的没有结束时间，按窗口上限放宽一拍）。 */
  private runFilters(q: Record<string, string | null | undefined>): RunFilters {
    const now = Date.now();
    const hour = observabilityPolicy.tracesDefaultHours * 3600_000;
    const from = parseTime(q.endedAfter ?? q.from, new Date(now - hour));
    const to = parseTime(q.endedBefore ?? q.to, new Date(now + hour));
    return { ...q, from, to };
  }

  async listRuns(
    userId: string,
    q: Record<string, string | null | undefined>,
    page: number,
    pageSize: number,
  ) {
    const { rows, total } = await this.query.listRuns(
      userId,
      this.runFilters(q),
      page,
      pageSize,
    );
    const children = await this.query.countChildren(rows.map(r => r.id));
    return {
      runs: rows.map(r => toSummary(r, children.get(r.id) ?? 0)),
      page,
      pageSize,
      total,
    };
  }

  async getRun(userId: string, runId: string) {
    const run = await this.query.getRun(userId, runId);
    if (!run) return null;
    const children = await this.query.childSummaries(runId);
    const [steps, modelCalls, toolCalls, compactions] = await Promise.all([
      this.query.stepsOf([runId]),
      this.query.modelCallsOf(runId),
      this.query.toolCallsOf(runId),
      this.query.compactionsOf(runId),
    ]);
    const childCounts = await this.query.countChildren(children.map(c => c.id));
    return {
      // 单条带上运行参数与预算：任务类别 × 参数的对照要看它们。
      run: {
        ...toSummary(run, children.length),
        params: run.params,
        budget: run.budget,
      },
      steps,
      modelCalls,
      toolCalls,
      compactions: compactions.map(c => ({ ...c, cutSeq: Number(c.cutSeq) })),
      children: children.map(c => toSummary(c, childCounts.get(c.id) ?? 0)),
    };
  }

  async listTraces(
    userId: string,
    q: Record<string, string | null | undefined>,
    page: number,
    pageSize: number,
  ) {
    const to = parseTime(q.to, new Date());
    const from = parseTime(
      q.from,
      new Date(
        to.getTime() - observabilityPolicy.tracesDefaultHours * 3600_000,
      ),
    );
    const { rows, total } = await this.query.listTraces(
      userId,
      {
        turnId: q.turnId,
        conversationId: q.conversationId,
        traceId: q.traceId,
        from,
        to,
      },
      page,
      pageSize,
    );
    return {
      traces: rows.map(({ runs: _runs, ...trace }) => ({ ...trace })),
      page,
      pageSize,
      total,
    };
  }

  async getTrace(userId: string, traceId: string) {
    const trace = await this.query.getTrace(userId, traceId);
    if (!trace) return null;
    const { runs: _runs, ...traceRow } = trace;
    const runs = await this.query.runsByTrace(traceId);
    const steps = await this.query.stepsOf(runs.map(r => r.id));
    const byRun = new Map<string, RunStep[]>();
    for (const step of steps)
      byRun.set(step.runId, [...(byRun.get(step.runId) ?? []), step]);
    const children = await this.query.countChildren(runs.map(r => r.id));
    return {
      trace: traceRow,
      job: trace.jobId ? await this.query.jobOf(trace.jobId) : null,
      runs: runs.map(r => {
        const { loadMs, ...summary } = toSummary(r, children.get(r.id) ?? 0);
        return { ...summary, loadMs, stepList: byRun.get(r.id) ?? [] };
      }),
    };
  }

  /** 日志条目只对本人开放：以 request_traces / run_records 里该追踪标识的归属为准，查不到回空。 */
  async queryLogs(
    userId: string,
    q: Record<string, string | null | undefined>,
  ) {
    const empty: LogQueryResult = {
      entries: [],
      scannedFiles: 0,
      truncated: false,
    };
    const maxWindow = observabilityPolicy.logQueryMaxWindowDays * 24 * 3600_000;
    const to = parseTime(q.to, new Date());
    const from = parseTime(
      q.from,
      new Date(
        to.getTime() - observabilityPolicy.tracesDefaultHours * 3600_000,
      ),
    );
    if (to.getTime() - from.getTime() > maxWindow) {
      throw new ValidationException(
        `time window must be <= ${observabilityPolicy.logQueryMaxWindowDays} days`,
      );
    }
    const traceId = String(q.traceId);
    if (!(await this.query.ownsTrace(userId, traceId))) return empty;
    return this.logs.query({
      traceId,
      runId: q.runId,
      from,
      to,
      level: q.level,
      limit: Math.min(
        Number(q.limit) || 200,
        observabilityPolicy.logQueryMaxEntries,
      ),
      order: q.order === 'desc' ? 'desc' : 'asc',
    });
  }

  async stats(userId: string, q: Record<string, string | null | undefined>) {
    const metric = String(q.metric);
    const allowed = RunQueryRepository.dimensionsOf(metric);
    if (!allowed.length)
      throw new ValidationException(`unknown metric ${metric}`);
    const groupBy = String(q.groupBy ?? '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);
    const bad = groupBy.filter(d => !allowed.includes(d));
    if (bad.length) {
      throw new ValidationException(
        `groupBy ${bad.join(', ')} is not available for metric ${metric}`,
      );
    }
    const to = parseTime(q.to, new Date());
    const from = parseTime(
      q.from,
      new Date(
        to.getTime() - observabilityPolicy.statsDefaultDays * 24 * 3600_000,
      ),
    );
    const rows = await this.query.stats(userId, metric, from, to, groupBy, q);
    if (rows.length > observabilityPolicy.statsMaxGroups) {
      throw new ValidationException(
        `too many groups (${rows.length}); add a filter or drop a dimension`,
      );
    }
    return {
      metric,
      from: from.toISOString(),
      to: to.toISOString(),
      groupBy,
      rows,
    };
  }

  async health(userId: string) {
    const now = new Date();
    const [instances, last24h, basics] = await Promise.all([
      this.sampler.readAll().catch(() => []),
      this.query.last24h(userId, new Date(now.getTime() - 24 * 3600_000)),
      this.healthPort
        .check()
        .catch(() => ({ ok: false, db: false, redis: false })),
    ]);
    return {
      observedAt: now.toISOString(),
      db: { ok: basics.db },
      redis: { ok: basics.redis },
      observability: { enabled: await loadObservabilityFlag(userId) },
      last24h,
      instances,
    };
  }
}

/** 日志条目读取的端口：实现按小时选文件扫，测试可换内存版。 */
export interface LogFileReaderPort {
  query(q: {
    traceId: string;
    runId?: string | null;
    from: Date;
    to: Date;
    level?: string | null;
    limit: number;
    order: 'asc' | 'desc';
  }): Promise<LogQueryResult>;
}

export type { LogEntry };
