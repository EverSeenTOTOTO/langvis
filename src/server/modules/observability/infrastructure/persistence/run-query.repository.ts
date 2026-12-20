import { Inject } from '@nestjs/common';
import { In } from 'typeorm';
import { DatabaseService } from '@/server/infrastructure/database/database.service';
import { JobEntity } from '@/shared/entities/Job';
import { RunCompactionEntity } from '@/shared/entities/RunCompaction';
import { RunModelCallEntity } from '@/shared/entities/RunModelCall';
import { RunRecordEntity } from '@/shared/entities/RunRecord';
import { RunStepEntity } from '@/shared/entities/RunStep';
import { RunToolCallEntity } from '@/shared/entities/RunToolCall';
import type {
  RunCompaction,
  RunModelCall,
  RunRecord,
  RunStep,
  RunToolCall,
} from '@/shared/types/observability';
import type {
  JobLink,
  RunFilters,
  RunQueryPort,
  StatsFilters,
  TraceWithRuns,
} from '../../domain/port/run-query.port';

// 维度 → SQL 表达式：白名单，拼进 GROUP BY 的只有这里的字符串，值全部走参数。
const RUN_DIMS: Record<string, string> = {
  day: `to_char(date_trunc('day', r."endedAt" AT TIME ZONE 'UTC'), 'YYYY-MM-DD"T"HH24:MI:SS') || '.000Z'`,
  model: 'r."modelId"',
  preset: 'r.preset',
  source: 'r.source',
  workdirType: 'r."workdirType"',
  version: 'r."serviceVersion"',
  conversationId: 'r."conversationId"',
  rootJobId: 'r."rootJobId"',
  status: 'r.status',
  errorCode: 'r."endErrorCode"',
  gate: 'r."guardGate"',
};
const TOOL_DIMS: Record<string, string> = {
  tool: 't.name',
  failureCategory: 't."failureCategory"',
};
const CALL_DIMS: Record<string, string> = {
  day: `to_char(date_trunc('day', m."createdAt" AT TIME ZONE 'UTC'), 'YYYY-MM-DD"T"HH24:MI:SS') || '.000Z'`,
  model: 'm."modelId"',
  kind: 'm.kind',
};

/** 每个指标允许的维度（接口契约 1.6）。 */
const METRIC_DIMS: Record<string, string[]> = {
  stepPhases: Object.keys(RUN_DIMS).filter(
    d => d !== 'status' && d !== 'errorCode' && d !== 'gate',
  ),
  parseFailures: Object.keys(RUN_DIMS).filter(
    d => d !== 'status' && d !== 'errorCode' && d !== 'gate',
  ),
  queueWait: Object.keys(RUN_DIMS).filter(
    d => d !== 'status' && d !== 'errorCode' && d !== 'gate',
  ),
  outcomes: [...Object.keys(RUN_DIMS)],
  guardAnswers: [...Object.keys(RUN_DIMS)],
  toolFailures: [
    ...Object.keys(RUN_DIMS).filter(
      d => d !== 'status' && d !== 'errorCode' && d !== 'gate',
    ),
    ...Object.keys(TOOL_DIMS),
  ],
  usage: [
    'day',
    'model',
    'preset',
    'source',
    'workdirType',
    'version',
    'conversationId',
    'kind',
  ],
};

const pct = (col: string, p: number, alias: string) =>
  `percentile_cont(${p}) WITHIN GROUP (ORDER BY ${col}) AS ${alias}`;

export class RunQueryRepository implements RunQueryPort {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  private get runs() {
    return this.db.getRepository(RunRecordEntity);
  }

  /** 运行表的公共 WHERE：归属 + 时间窗 + 过滤，参数顺序固定。窗口按结束时间取，运行中的行（endedAt 为空）按开始时间算。 */
  /** 写成两支可走索引的谓词而不是包一层 CASE：`idx_run_records_ended`（endedAt，非 running）正是给第一支用的。 */
  private runWhere(userId: string, filters: RunFilters, from: Date, to: Date) {
    const where = [
      'r."userId" = $1',
      `((r."status" <> 'running' AND r."endedAt" >= $2 AND r."endedAt" < $3)
        OR (r."status" = 'running' AND r."startedAt" >= $2 AND r."startedAt" < $3))`,
    ];
    const params: unknown[] = [userId, from, to];
    const eq = (column: string, value: string | null | undefined) => {
      if (!value) return;
      params.push(value);
      where.push(`${column} = $${params.length}`);
    };
    eq('r."conversationId"', filters.conversationId);
    eq('r."traceId"', filters.traceId);
    eq('r."rootJobId"', filters.rootJobId);
    eq('r."status"', filters.status);
    eq('r."modelId"', filters.modelId);
    eq('r."source"', filters.source);
    eq('r."preset"', filters.preset);
    eq('r."workdirType"', filters.workdirType);
    eq('r."serviceVersion"', filters.serviceVersion);
    if (filters.turnId) {
      params.push(filters.turnId);
      where.push(
        `(r."jobId" = (SELECT "id" FROM "jobs" WHERE "turnId" = $${params.length} LIMIT 1) OR r."rootJobId" = (SELECT "id" FROM "jobs" WHERE "turnId" = $${params.length} LIMIT 1))`,
      );
    }
    return { where: where.join(' AND '), params };
  }

  async listRuns(
    userId: string,
    filters: RunFilters,
    page: number,
    pageSize: number,
  ): Promise<{ rows: RunRecord[]; total: number }> {
    const { where, params } = this.runWhere(
      userId,
      filters,
      filters.from ?? new Date(0),
      filters.to ?? new Date(Date.now() + 24 * 3600_000),
    );
    const total = await this.runs.query(
      `SELECT count(*)::int AS total FROM run_records r WHERE ${where}`,
      params,
    );
    const rows = await this.runs.query(
      `SELECT r.* FROM run_records r WHERE ${where}
       ORDER BY (r.status = 'running') DESC,
                CASE WHEN r.status = 'running' THEN r."startedAt" ELSE r."endedAt" END DESC
       LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, pageSize, (page - 1) * pageSize],
    );
    return { rows, total: total[0]?.total ?? 0 };
  }

  async countChildren(runIds: string[]): Promise<Map<string, number>> {
    const map = new Map<string, number>();
    if (runIds.length === 0) return map;
    const rows = await this.runs.query(
      `SELECT "parentRunId", count(*)::int AS n FROM run_records
       WHERE "parentRunId" = ANY($1::varchar[]) GROUP BY "parentRunId"`,
      [runIds],
    );
    for (const row of rows) map.set(row.parentRunId, row.n);
    return map;
  }

  async getRun(userId: string, runId: string): Promise<RunRecord | null> {
    const rows = await this.runs.query(
      `SELECT * FROM run_records WHERE "id" = $1 AND "userId" = $2`,
      [runId, userId],
    );
    return rows[0] ?? null;
  }

  async stepsOf(runIds: string[]): Promise<RunStep[]> {
    if (runIds.length === 0) return [];
    return this.runs.manager.getRepository(RunStepEntity).find({
      where: { runId: In(runIds) },
      order: { runId: 'ASC', seq: 'ASC' },
    });
  }

  async modelCallsOf(runId: string): Promise<RunModelCall[]> {
    return this.runs.manager.getRepository(RunModelCallEntity).find({
      where: { runId },
      order: { createdAt: 'ASC' },
    });
  }

  async toolCallsOf(runId: string): Promise<RunToolCall[]> {
    return this.runs.manager.getRepository(RunToolCallEntity).find({
      where: { runId },
      order: { startedAt: 'ASC' },
    });
  }

  async compactionsOf(runId: string): Promise<RunCompaction[]> {
    return this.runs.manager.getRepository(RunCompactionEntity).find({
      where: { runId },
      order: { createdAt: 'ASC' },
    });
  }

  async childSummaries(parentRunId: string): Promise<RunRecord[]> {
    return this.runs.query(
      `SELECT * FROM run_records WHERE "parentRunId" = $1 ORDER BY "startedAt"`,
      [parentRunId],
    );
  }

  async listTraces(
    userId: string,
    filters: RunFilters,
    page: number,
    pageSize: number,
  ): Promise<{ rows: TraceWithRuns[]; total: number }> {
    const where = [
      't."userId" = $1',
      't."startedAt" >= $2',
      't."startedAt" < $3',
    ];
    const params: unknown[] = [
      userId,
      filters.from ?? new Date(0),
      filters.to ?? new Date(Date.now() + 24 * 3600_000),
    ];
    const eq = (column: string, value: string | null | undefined) => {
      if (!value) return;
      params.push(value);
      where.push(`${column} = $${params.length}`);
    };
    eq('t."turnId"', filters.turnId);
    eq('t."conversationId"', filters.conversationId);
    eq('t."traceId"', filters.traceId);
    const clause = where.join(' AND ');
    const total = await this.runs.query(
      `SELECT count(*)::int AS total FROM request_traces t WHERE ${clause}`,
      params,
    );
    const rows = await this.runs.query(
      `SELECT t.*, (SELECT count(*)::int FROM run_records r WHERE r."traceId" = t."traceId") AS runs
       FROM request_traces t WHERE ${clause}
       ORDER BY t."startedAt" DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, pageSize, (page - 1) * pageSize],
    );
    return { rows, total: total[0]?.total ?? 0 };
  }

  async getTrace(
    userId: string,
    traceId: string,
  ): Promise<TraceWithRuns | null> {
    const rows = await this.runs.query(
      `SELECT t.*, (SELECT count(*)::int FROM run_records r WHERE r."traceId" = t."traceId") AS runs
       FROM request_traces t WHERE t."traceId" = $1 AND t."userId" = $2`,
      [traceId, userId],
    );
    return rows[0] ?? null;
  }

  async jobOf(jobId: string): Promise<JobLink | null> {
    const job = await this.db.getRepository(JobEntity).findOneBy({ id: jobId });
    if (!job) return null;
    return {
      id: job.id,
      turnId: job.turnId,
      attempt: job.attempt,
      status: job.status,
      reason: job.reason,
      errorCode: job.errorCode,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      ttftMs: job.ttftMs,
    };
  }

  async runsByTrace(traceId: string): Promise<RunRecord[]> {
    return this.runs.query(
      `SELECT * FROM run_records WHERE "traceId" = $1 ORDER BY "startedAt"`,
      [traceId],
    );
  }

  async ownsTrace(userId: string, traceId: string): Promise<boolean> {
    const rows = await this.runs.query(
      `SELECT 1 FROM request_traces WHERE "traceId" = $1 AND "userId" = $2
       UNION ALL SELECT 1 FROM run_records WHERE "traceId" = $1 AND "userId" = $2 LIMIT 1`,
      [traceId, userId],
    );
    return rows.length > 0;
  }

  /** 指标 → 表、JOIN 与聚合列；维度按白名单拼，不认识的维度在服务层已经拒绝。 */
  async stats(
    userId: string,
    metric: string,
    from: Date,
    to: Date,
    groupBy: string[],
    filters: StatsFilters,
  ): Promise<Record<string, unknown>[]> {
    const runFilters: RunFilters = { ...filters };
    if (metric === 'usage')
      return this.usageStats(userId, from, to, groupBy, filters);
    if (metric === 'toolFailures') {
      return this.toolFailureStats(userId, from, to, groupBy, runFilters);
    }
    const { where, params } = this.runWhere(userId, runFilters, from, to);
    const exprs = groupBy.map(d => RUN_DIMS[d]!);
    const dims = exprs.map((e, i) => `${e} AS "${groupBy[i]}"`);
    const select = dims.length > 0 ? `${dims.join(', ')}, ` : '';
    const group = exprs.length > 0 ? ` GROUP BY ${exprs.join(', ')}` : '';
    let sql = '';
    let post:
      | ((row: Record<string, unknown>) => Record<string, unknown>)
      | null = null;
    switch (metric) {
      case 'stepPhases': {
        const cols = {
          total: 'totalMs',
          project: 'projectMs',
          chatTtft: 'chatTtftMs',
          chatStream: 'chatStreamMs',
          parse: 'parseMs',
          guard: 'guardMs',
          tools: 'toolsMs',
          persist: 'persistMs',
          push: 'pushMs',
          other: 'otherMs',
        };
        const aggs = Object.entries(cols)
          .map(
            ([key, col]) =>
              `${pct(`s."${col}"`, 0.5, `${key}_p50`)}, ${pct(`s."${col}"`, 0.95, `${key}_p95`)}`,
          )
          .join(', ');
        sql = `SELECT ${select}count(*)::int AS steps, ${aggs} FROM run_steps s JOIN run_records r ON r.id = s."runId" WHERE ${where}${group}`;
        post = row => {
          const out: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(row)) {
            const m = /^(.*?)_(p50|p95)$/.exec(k);
            if (!m) {
              out[k] = v;
              continue;
            }
            out[m[1]] = { ...(out[m[1]] as object), [m[2]]: v };
          }
          return out;
        };
        break;
      }
      case 'parseFailures':
        sql = `SELECT ${select}count(*)::int AS steps,
          count(*) FILTER (WHERE s."parseFailed")::int AS parse_failures,
          count(*) FILTER (WHERE s."emptyResponse")::int AS empty_responses,
          count(*) FILTER (WHERE s."stepsSinceCompaction" > 0)::int AS post_compaction_steps,
          count(*) FILTER (WHERE s."parseFailed" AND s."stepsSinceCompaction" > 0)::int AS post_compaction_failures
          FROM run_steps s JOIN run_records r ON r.id = s."runId" WHERE ${where}${group}`;
        post = row => ({
          ...row,
          parse_failure_rate: row.steps
            ? Number(row.parse_failures) / Number(row.steps)
            : 0,
          post_compaction_parse_failure_rate: row.post_compaction_steps
            ? Number(row.post_compaction_failures) /
              Number(row.post_compaction_steps)
            : 0,
        });
        break;
      case 'guardAnswers':
        sql = `SELECT ${select}count(*)::int AS runs,
          count(*) FILTER (WHERE r.status = 'guard_answered')::int AS guard_answers
          FROM run_records r WHERE ${where} AND r."jobId" IS NOT NULL${group}`;
        post = row => ({
          ...row,
          guard_answer_rate: row.runs
            ? Number(row.guard_answers) / Number(row.runs)
            : 0,
        });
        break;
      case 'queueWait':
        sql = `SELECT ${select}count(*)::int AS runs, ${pct('r."queueWaitMs"', 0.5, 'p50')}, ${pct('r."queueWaitMs"', 0.95, 'p95')}, max(r."queueWaitMs")::int AS max
          FROM run_records r WHERE ${where} AND r."jobId" IS NOT NULL${group}`;
        break;
      case 'outcomes':
        sql = `SELECT ${select}count(*)::int AS runs,
          avg(r.steps)::float8 AS avg_steps, avg(r."durationMs")::float8 AS avg_duration_ms,
          avg(r."promptTokens")::float8 AS avg_prompt_tokens, avg(r."completionTokens")::float8 AS avg_completion_tokens
          FROM run_records r WHERE ${where}${group}`;
        post = row => ({ ...row, share: 0 });
        break;
      default:
        throw new Error(`Unknown metric: ${metric}`);
    }
    const rows = await this.runs.query(sql, params);
    const mapped = post ? rows.map(post) : rows;
    if (metric === 'outcomes') {
      const total = rows.reduce(
        (sum: number, r: Record<string, unknown>) => sum + Number(r.runs),
        0,
      );
      for (const row of mapped as Record<string, unknown>[])
        row.share = total ? Number(row.runs) / total : 0;
    }
    return mapped;
  }

  private async toolFailureStats(
    userId: string,
    from: Date,
    to: Date,
    groupBy: string[],
    filters: RunFilters,
  ) {
    const { where, params } = this.runWhere(userId, filters, from, to);
    const exprs = groupBy.map(d => (RUN_DIMS[d] ?? TOOL_DIMS[d])!);
    const dims = exprs.map((e, i) => `${e} AS "${groupBy[i]}"`);
    const select = dims.length > 0 ? `${dims.join(', ')}, ` : '';
    const group = exprs.length > 0 ? ` GROUP BY ${exprs.join(', ')}` : '';
    const cat = (c: string) =>
      `count(*) FILTER (WHERE t."failureCategory" = '${c}')::int AS ${c}`;
    const rows = await this.runs.query(
      `SELECT ${select}count(*)::int AS calls,
        count(*) FILTER (WHERE t.status = 'failed')::int AS failures,
        ${cat('invalid_input')}, ${cat('execution')}, ${cat('timeout')}, ${cat('denied')}, ${cat('cancelled')}
       FROM run_tool_calls t JOIN run_records r ON r.id = t."runId"
       WHERE ${where}${group}`,
      params,
    );
    return (rows as Record<string, unknown>[]).map(row => ({
      ...row,
      failure_rate: Number(row.calls)
        ? Number(row.failures) / Number(row.calls)
        : 0,
    }));
  }

  private async usageStats(
    userId: string,
    from: Date,
    to: Date,
    groupBy: string[],
    filters: StatsFilters,
  ) {
    const where = [
      '(m."conversationId" IS NULL OR c."userId" = $1)',
      'm."createdAt" >= $2',
      'm."createdAt" < $3',
    ];
    const params: unknown[] = [userId, from, to];
    const eq = (column: string, value: string | null | undefined) => {
      if (!value) return;
      params.push(value);
      where.push(`${column} = $${params.length}`);
    };
    eq('r."modelId"', filters.modelId);
    eq('r.preset', filters.preset);
    eq('r.source', filters.source);
    eq('r."workdirType"', filters.workdirType);
    eq('r."serviceVersion"', filters.serviceVersion);
    eq('m."conversationId"', filters.conversationId);
    eq('r."rootJobId"', filters.rootJobId);
    const exprs = groupBy.map(d => CALL_DIMS[d] ?? RUN_DIMS[d]!);
    const dims = exprs.map((e, i) => `${e} AS "${groupBy[i]}"`);
    const select = dims.length > 0 ? `${dims.join(', ')}, ` : '';
    const group = exprs.length > 0 ? ` GROUP BY ${exprs.join(', ')}` : '';
    return this.runs.query(
      `SELECT ${select}count(*)::int AS calls,
        COALESCE(sum(m."promptTokens"), 0)::float8 AS prompt_tokens,
        COALESCE(sum(m."completionTokens"), 0)::float8 AS completion_tokens,
        sum(m."cachedTokens")::float8 AS cached_tokens,
        COALESCE(sum(m."estPromptTokens"), 0)::float8 AS est_prompt_tokens,
        COALESCE(sum(m."estCompletionTokens"), 0)::float8 AS est_completion_tokens,
        count(*) FILTER (WHERE m."usageSource" = 'provider')::int AS provider_calls,
        count(*) FILTER (WHERE m."usageSource" = 'estimate')::int AS estimate_calls
       FROM run_model_calls m
       LEFT JOIN run_records r ON r.id = m."runId"
       LEFT JOIN conversations c ON c.id = m."conversationId"
       WHERE ${where.join(' AND ')}${group}`,
      params,
    );
  }

  async last24h(userId: string, from: Date) {
    const terminalRows = await this.runs.query(
      `SELECT status, count(*)::int AS n FROM run_records
       WHERE "userId" = $1 AND "endedAt" >= $2 GROUP BY status`,
      [userId, from],
    );
    const errorRows = await this.runs.query(
      `SELECT "errorCode", count(*)::int AS n FROM run_model_calls
       WHERE "createdAt" >= $1 AND status = 'error' AND kind = 'chat' AND "errorCode" IS NOT NULL
         AND ("conversationId" IS NULL OR "conversationId" IN (SELECT id FROM conversations WHERE "userId" = $2))
       GROUP BY "errorCode"`,
      [from, userId],
    );
    const wait = await this.runs.query(
      `SELECT ${pct('"queueWaitMs"', 0.5, 'p50')}, ${pct('"queueWaitMs"', 0.95, 'p95')}
       FROM run_records WHERE "userId" = $1 AND "endedAt" >= $2 AND "jobId" IS NOT NULL`,
      [userId, from],
    );
    return {
      terminal: Object.fromEntries(
        terminalRows.map((r: { status: string; n: number }) => [r.status, r.n]),
      ),
      upstreamErrors: Object.fromEntries(
        errorRows.map((r: { errorCode: string; n: number }) => [
          r.errorCode,
          r.n,
        ]),
      ),
      queueWait:
        wait[0]?.p50 === null
          ? null
          : { p50: wait[0]?.p50 ?? null, p95: wait[0]?.p95 ?? null },
    };
  }

  /** 维度白名单：指标不认的维度在这里就是 400 的依据。 */
  static dimensionsOf(metric: string): string[] {
    return METRIC_DIMS[metric] ?? [];
  }
}
