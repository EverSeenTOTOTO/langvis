import { Inject } from '@nestjs/common';
import { JobEntity } from '@/shared/entities/Job';
import type { Job, JobTerminalStatus } from '@/shared/types/job';
import { DatabaseService } from '@/server/infrastructure/database/database.service';
import type {
  JobFinishFields,
  JobRepositoryPort,
} from '../../domain/port/job.repository.port';

// pg 驱动的行形状(timestamp→Date,jsonb→对象,int→number)。
type JobRow = {
  id: string;
  conversationId: string;
  turnId: string;
  payload: Job['payload'];
  attempt: number;
  status: Job['status'];
  reason: string | null;
  owner: string | null;
  leaseExpiresAt: Date | null;
  cancelRequested: boolean;
  clientRequestId: string | null;
  ttftMs: number | null;
  tokens: Record<string, number> | null;
  upstreamResponseId: string | null;
  errorCode: string | null;
  createdAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
};

const toJob = (r: JobRow): Job => ({ ...r });

// 时间戳一律由应用层给值(new Date() 作参数):库的 now() 是库时钟(会话 UTC),
// 与应用写的 createdAt 差一个时区——同一行里 startedAt 会比 createdAt 早 8 小时。

// QueryFailedError 会把驱动错误的字段抄到自身,但不保证——两处都查。
const isUniqueViolation = (err: unknown): boolean => {
  const e = err as { code?: string; driverError?: { code?: string } };
  return e?.code === '23505' || e?.driverError?.code === '23505';
};

export class JobRepository implements JobRepositoryPort {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  async insert(job: Job): Promise<void> {
    await this.db.getRepository(JobEntity).insert(job);
  }

  async findById(id: string): Promise<Job | null> {
    const rows = await this.rows(`SELECT * FROM "jobs" WHERE "id" = $1`, [id]);
    return rows[0] ? toJob(rows[0]) : null;
  }

  async findActiveByConversation(conversationId: string): Promise<Job[]> {
    // 写成 OR 而不是 IN:规划器能把每个 OR 分支各自匹配到一个部分索引(BitmapOr),IN 不行——会退化成全表扫。
    const rows = await this.rows(
      `SELECT * FROM "jobs"
       WHERE "conversationId" = $1
         AND ("status" = 'pending' OR "status" = 'running')
       ORDER BY "createdAt" ASC`,
      [conversationId],
    );
    return rows.map(toJob);
  }

  async findByTurn(turnId: string): Promise<Job[]> {
    const rows = await this.rows(
      `SELECT * FROM "jobs" WHERE "turnId" = $1 ORDER BY "attempt" ASC`,
      [turnId],
    );
    return rows.map(toJob);
  }

  async findByClientRequest(
    conversationId: string,
    clientRequestId: string,
  ): Promise<Job | null> {
    const rows = await this.rows(
      `SELECT * FROM "jobs"
       WHERE "conversationId" = $1 AND "clientRequestId" = $2
       LIMIT 1`,
      [conversationId, clientRequestId],
    );
    return rows[0] ? toJob(rows[0]) : null;
  }

  async findClaimable(limit: number): Promise<Job[]> {
    const rows = await this.rows(
      `SELECT p.* FROM "jobs" p
       WHERE p."status" = 'pending'
         AND NOT EXISTS (
           SELECT 1 FROM "jobs" r
           WHERE r."conversationId" = p."conversationId" AND r."status" = 'running'
         )
       ORDER BY p."createdAt" ASC
       LIMIT $1`,
      [limit],
    );
    return rows.map(toJob);
  }

  async claim(
    jobId: string,
    owner: string,
    leaseUntil: Date,
  ): Promise<Job | null> {
    try {
      const rows = await this.rows(
        `UPDATE "jobs" j
         SET "status" = 'running', "owner" = $1, "leaseExpiresAt" = $2, "startedAt" = $4
         WHERE j."id" = $3 AND j."status" = 'pending'
           AND NOT EXISTS (
             SELECT 1 FROM "jobs" r
             WHERE r."conversationId" = j."conversationId" AND r."status" = 'running'
           )
         RETURNING j.*`,
        [owner, leaseUntil, jobId, new Date()],
      );
      return rows[0] ? toJob(rows[0]) : null;
    } catch (err) {
      // 同会话两个 pending 被并发认领:后到者撞"每会话至多一个 running"的唯一索引,让位即可。
      if (isUniqueViolation(err)) return null;
      throw err;
    }
  }

  async heartbeat(
    jobId: string,
    owner: string,
    leaseUntil: Date,
  ): Promise<boolean> {
    const rows = await this.rows(
      `UPDATE "jobs" SET "leaseExpiresAt" = $3
       WHERE "id" = $1 AND "owner" = $2 AND "status" = 'running'
       RETURNING "id"`,
      [jobId, owner, leaseUntil],
    );
    return rows.length > 0;
  }

  async requestCancel(
    conversationId: string,
    reason: string,
  ): Promise<{ cancelled: Job[]; running: Job[] }> {
    return this.db.transaction(async () => {
      const cancelled = await this.rows(
        `UPDATE "jobs"
         SET "status" = 'cancelled', "cancelRequested" = true, "reason" = $2, "finishedAt" = $3
         WHERE "conversationId" = $1 AND "status" = 'pending'
         RETURNING *`,
        [conversationId, reason, new Date()],
      );
      const running = await this.rows(
        `UPDATE "jobs" SET "cancelRequested" = true, "reason" = $2
         WHERE "conversationId" = $1 AND "status" = 'running'
         RETURNING *`,
        [conversationId, reason],
      );
      return { cancelled: cancelled.map(toJob), running: running.map(toJob) };
    });
  }

  async finish(
    jobId: string,
    status: JobTerminalStatus,
    fields: JobFinishFields = {},
  ): Promise<boolean> {
    // 终态只能来自 running(排队的取消走 requestCancel);已终态 → 0 行。
    const rows = await this.rows(
      `UPDATE "jobs"
       SET "status" = $2,
           "reason" = COALESCE($3, "reason"),
           "errorCode" = $4,
           "ttftMs" = COALESCE($5, "ttftMs"),
           "tokens" = COALESCE($6::jsonb, "tokens"),
           "upstreamResponseId" = COALESCE($7, "upstreamResponseId"),
           "leaseExpiresAt" = NULL,
           "finishedAt" = $8
       WHERE "id" = $1 AND "status" = 'running'
       RETURNING "id"`,
      [
        jobId,
        status,
        fields.reason ?? null,
        fields.errorCode ?? null,
        fields.ttftMs ?? null,
        fields.tokens ? JSON.stringify(fields.tokens) : null,
        fields.upstreamResponseId ?? null,
        new Date(),
      ],
    );
    return rows.length > 0;
  }

  async reclaimExpired(now: Date): Promise<Job[]> {
    const rows = await this.rows(
      `UPDATE "jobs"
       SET "status" = CASE WHEN "cancelRequested" THEN 'cancelled' ELSE 'interrupted' END,
           "reason" = CASE
             WHEN "cancelRequested" THEN COALESCE("reason", 'cancelled')
             ELSE 'worker lease expired'
           END,
           "leaseExpiresAt" = NULL,
           "finishedAt" = $1
       WHERE "status" = 'running' AND "leaseExpiresAt" < $1
       RETURNING *`,
      [now],
    );
    return rows.map(toJob);
  }

  async deleteForRewind(
    conversationId: string,
    turnIds: string[],
  ): Promise<number> {
    const raw: unknown = await this.db.getRepository(JobEntity).query(
      `DELETE FROM "jobs"
         WHERE "conversationId" = $1
           AND ("turnId" = ANY($2::varchar[]) OR "status" = 'pending')`,
      [conversationId, turnIds],
    );
    return Array.isArray(raw) && typeof raw[1] === 'number' ? raw[1] : 0;
  }

  /** TypeORM 对 UPDATE/DELETE 的 query() 返回 [rows, rowCount](SELECT 直接返回 rows)——统一取 rows。 */
  private async rows(sql: string, params: unknown[]): Promise<JobRow[]> {
    const raw: unknown = await this.db
      .getRepository(JobEntity)
      .query(sql, params);
    if (Array.isArray(raw) && raw.length === 2 && Array.isArray(raw[0])) {
      return raw[0] as JobRow[];
    }
    return raw as JobRow[];
  }
}
