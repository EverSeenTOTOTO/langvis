import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import type { RunToolCall } from '@/shared/types/observability';

export { RunToolCall };

@Entity('run_tool_calls')
@Index('idx_run_tool_calls_run', ['runId'])
@Index('idx_run_tool_calls_created', ['createdAt'])
@Index('idx_run_tool_calls_name', ['name', 'createdAt'])
export class RunToolCallEntity implements RunToolCall {
  /** ToolCall 的 id（tc_…）。 */
  @PrimaryColumn('varchar', { length: 16 })
  id!: string;

  @Column({ type: 'varchar', length: 16 })
  runId!: string;

  @Column({ type: 'integer' })
  stepSeq!: number;

  @Column({ type: 'varchar', length: 64 })
  name!: string;

  @Column({ type: 'jsonb' })
  args!: Record<string, unknown>;

  @Column({ type: 'varchar', length: 16 })
  status!: RunToolCall['status'];

  @Column({ type: 'varchar', length: 16, nullable: true })
  failureCategory!: RunToolCall['failureCategory'];

  @Column({ type: 'varchar', length: 32, nullable: true })
  errorCode!: string | null;

  @Column({ type: 'text', nullable: true })
  error!: string | null;

  @Column({ type: 'jsonb', nullable: true })
  digest!: any;

  @Column({ type: 'integer' })
  durationMs!: number;

  @Column({ type: 'boolean' })
  offloaded!: boolean;

  /** 向用户提问 / 审批的调用才有：谁答的。 */
  @Column({ type: 'varchar', length: 64, nullable: true })
  answeredBy!: string | null;

  @Column({ type: 'timestamp' })
  startedAt!: Date;

  /** 落行时间——聚合按它取窗口（调用开始可能早于窗口）。 */
  @Column({ type: 'timestamp' })
  createdAt!: Date;
}
