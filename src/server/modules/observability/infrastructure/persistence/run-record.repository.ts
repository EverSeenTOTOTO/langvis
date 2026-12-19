import { Inject } from '@nestjs/common';
import { LessThan } from 'typeorm';
import { DatabaseService } from '@/server/infrastructure/database/database.service';
import { RequestTraceEntity } from '@/shared/entities/RequestTrace';
import { RunCompactionEntity } from '@/shared/entities/RunCompaction';
import { RunModelCallEntity } from '@/shared/entities/RunModelCall';
import { RunRecordEntity } from '@/shared/entities/RunRecord';
import { RunStepEntity } from '@/shared/entities/RunStep';
import { RunToolCallEntity } from '@/shared/entities/RunToolCall';
import type {
  RequestTraceRow,
  RunCompaction,
  RunModelCall,
  RunRecord,
  RunStep,
} from '@/shared/types/observability';
import type { RunToolCall } from '@/shared/entities/RunToolCall';
import type { RunRecordRepositoryPort } from '../../domain/port/run-record.repository.port';

// 记录表的唯一入口（基线决策 14）：拆到独立库或 schema 时换的是这里的数据源，不是业务代码。
export class RunRecordRepository implements RunRecordRepositoryPort {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  // jsonb 记录列（Record<string, any>）让 TypeORM 的 QueryDeepPartialEntity 推导失败，入参只能 cast。
  async insertRun(row: RunRecord): Promise<void> {
    await this.db.getRepository(RunRecordEntity).insert(row as any);
  }

  async updateRunIfRunning(
    id: string,
    patch: Partial<RunRecord>,
  ): Promise<boolean> {
    const result = await this.db
      .getRepository(RunRecordEntity)
      .update({ id, status: 'running' }, patch as any);
    return (result.affected ?? 0) > 0;
  }

  async insertSteps(rows: RunStep[]): Promise<void> {
    if (rows.length === 0) return;
    await this.db.getRepository(RunStepEntity).insert(rows);
  }

  async insertModelCalls(rows: RunModelCall[]): Promise<void> {
    if (rows.length === 0) return;
    await this.db.getRepository(RunModelCallEntity).insert(rows);
  }

  async insertToolCalls(rows: RunToolCall[]): Promise<void> {
    if (rows.length === 0) return;
    await this.db.getRepository(RunToolCallEntity).insert(rows);
  }

  async insertCompactions(rows: RunCompaction[]): Promise<void> {
    if (rows.length === 0) return;
    await this.db.getRepository(RunCompactionEntity).insert(rows);
  }

  async upsertRequestTrace(row: RequestTraceRow): Promise<void> {
    await this.db
      .getRepository(RequestTraceEntity)
      .upsert(row, { conflictPaths: ['traceId'] });
  }

  async deleteByRootJob(rootJobId: string): Promise<number> {
    const result = await this.db
      .getRepository(RunRecordEntity)
      .delete({ rootJobId });
    return result.affected ?? 0;
  }

  async countRunningOrphans(olderThan: Date): Promise<number> {
    return this.db.getRepository(RunRecordEntity).count({
      where: { status: 'running', startedAt: LessThan(olderThan) },
    });
  }
}
