import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import type { RequestTraceRow } from '@/shared/types/observability';

export { RequestTraceRow };

// 与作业相关的请求一行（有 turnId 或 jobId 才落）：请求 → 作业 → 运行的链路从这里起头。
@Entity('request_traces')
@Index('idx_request_traces_turn', ['turnId', 'startedAt'])
@Index('idx_request_traces_conversation', ['conversationId', 'startedAt'])
@Index('idx_request_traces_job', ['jobId'])
export class RequestTraceEntity implements RequestTraceRow {
  @PrimaryColumn('varchar', { length: 64 })
  traceId!: string;

  @Column({ type: 'varchar', length: 64, nullable: true })
  userId!: string | null;

  @Column({ type: 'varchar', length: 8 })
  method!: string;

  @Column({ type: 'varchar', length: 256 })
  route!: string;

  @Column({ type: 'varchar', length: 1024 })
  path!: string;

  @Column({ type: 'varchar', length: 8 })
  mode!: RequestTraceRow['mode'];

  @Column({ type: 'integer', nullable: true })
  statusCode!: number | null;

  @Column({ type: 'timestamp' })
  startedAt!: Date;

  @Column({ type: 'integer', nullable: true })
  durationMs!: number | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  conversationId!: string | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  turnId!: string | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  jobId!: string | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  rootJobId!: string | null;

  @Column({ type: 'varchar', length: 256, nullable: true })
  userAgent!: string | null;

  @Column({ type: 'text', nullable: true })
  error!: string | null;
}
