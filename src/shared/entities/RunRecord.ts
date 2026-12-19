import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import type { RunRecord } from '@/shared/types/observability';

export { RunRecord };

// 运行记录（可观测性基线 §4）：作业运行 = 作业 id，子运行 run_…；时间戳全部应用给值。索引由迁移 1788134400013 建。
@Entity('run_records')
@Index('idx_run_records_conversation', ['conversationId', 'createdAt'])
@Index('idx_run_records_root_job', ['rootJobId'])
@Index('idx_run_records_ended', ['endedAt'], { where: `"status" <> 'running'` })
@Index('idx_run_records_created', ['createdAt'])
@Index('idx_run_records_trace', ['traceId'])
@Index('idx_run_records_model', ['modelId', 'createdAt'])
@Index('idx_run_records_version', ['serviceVersion', 'createdAt'])
export class RunRecordEntity implements RunRecord {
  @PrimaryColumn('varchar', { length: 16 })
  id!: string;

  @Column({ type: 'varchar', length: 16 })
  conversationId!: string;

  @Column({ type: 'varchar', length: 16, nullable: true })
  rootJobId!: string | null;

  /** 作业运行 = 作业 id；子运行为空（子运行没有作业行，故无外键）。 */
  @Column({ type: 'varchar', length: 16, nullable: true })
  jobId!: string | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  parentRunId!: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  traceId!: string | null;

  @Column({ type: 'varchar', length: 64 })
  userId!: string;

  @Column({ type: 'varchar', length: 16 })
  source!: RunRecord['source'];

  @Column({ type: 'varchar', length: 64 })
  preset!: string;

  @Column({ type: 'varchar', length: 16 })
  workdirType!: RunRecord['workdirType'];

  @Column({ type: 'varchar', length: 128 })
  modelId!: string;

  @Column({ type: 'varchar', length: 64 })
  serviceVersion!: string;

  @Column({ type: 'jsonb' })
  params!: Record<string, unknown>;

  @Column({ type: 'jsonb' })
  budget!: Record<string, unknown>;

  @Column({ type: 'varchar', length: 16, default: 'running' })
  status!: RunRecord['status'];

  @Column({ type: 'varchar', length: 32, nullable: true })
  endErrorCode!: string | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  cancelSource!: RunRecord['cancelSource'];

  @Column({ type: 'varchar', length: 16, nullable: true })
  guardGate!: RunRecord['guardGate'];

  @Column({ type: 'timestamp', nullable: true })
  submittedAt!: Date | null;

  @Column({ type: 'timestamp' })
  startedAt!: Date;

  @Column({ type: 'timestamp', nullable: true })
  firstChunkAt!: Date | null;

  @Column({ type: 'timestamp', nullable: true })
  endedAt!: Date | null;

  @Column({ type: 'integer', nullable: true })
  queueWaitMs!: number | null;

  @Column({ type: 'integer', nullable: true })
  loadMs!: number | null;

  @Column({ type: 'integer', nullable: true })
  durationMs!: number | null;

  @Column({ type: 'integer', default: 0 })
  steps!: number;

  @Column({ type: 'integer', default: 0 })
  toolCalls!: number;

  @Column({ type: 'integer', default: 0 })
  parseFailures!: number;

  @Column({ type: 'integer', default: 0 })
  emptyResponses!: number;

  @Column({ type: 'integer', default: 0 })
  promptTokens!: number;

  @Column({ type: 'integer', default: 0 })
  completionTokens!: number;

  @Column({ type: 'integer', nullable: true })
  cachedTokens!: number | null;

  @Column({ type: 'integer', default: 0 })
  estPromptTokens!: number;

  @Column({ type: 'integer', default: 0 })
  estCompletionTokens!: number;

  @Column({ type: 'varchar', length: 16, default: 'none' })
  usageSource!: RunRecord['usageSource'];

  @Column({ type: 'boolean', default: false })
  incomplete!: boolean;

  @Column({ type: 'timestamp' })
  createdAt!: Date;

  @Column({ type: 'timestamp' })
  updatedAt!: Date;
}
