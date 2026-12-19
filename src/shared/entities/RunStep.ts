import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import type { RunStep } from '@/shared/types/observability';

export { RunStep };

@Entity('run_steps')
@Index('idx_run_steps_run_seq', ['runId', 'seq'], { unique: true })
export class RunStepEntity implements RunStep {
  @PrimaryColumn('varchar', { length: 16 })
  id!: string;

  @Column({ type: 'varchar', length: 16 })
  runId!: string;

  @Column({ type: 'integer' })
  seq!: number;

  @Column({ type: 'timestamp' })
  startedAt!: Date;

  @Column({ type: 'integer' })
  totalMs!: number;

  @Column({ type: 'integer' })
  projectMs!: number;

  @Column({ type: 'integer' })
  chatTtftMs!: number;

  @Column({ type: 'integer' })
  chatStreamMs!: number;

  @Column({ type: 'integer' })
  parseMs!: number;

  @Column({ type: 'integer' })
  guardMs!: number;

  @Column({ type: 'integer' })
  toolsMs!: number;

  @Column({ type: 'integer' })
  persistMs!: number;

  @Column({ type: 'integer' })
  pushMs!: number;

  @Column({ type: 'integer' })
  otherMs!: number;

  @Column({ type: 'integer' })
  viewTokens!: number;

  @Column({ type: 'integer' })
  viewWindowTokens!: number;

  @Column({ type: 'integer' })
  stepsSinceCompaction!: number;

  @Column({ type: 'boolean' })
  emptyResponse!: boolean;

  @Column({ type: 'boolean' })
  parseFailed!: boolean;

  @Column({ type: 'text', nullable: true })
  parseError!: string | null;

  /** 只在解析失败或空响应时写（上限由策略定）。 */
  @Column({ type: 'text', nullable: true })
  rawText!: string | null;

  @Column({ type: 'varchar', length: 16 })
  guardDecision!: RunStep['guardDecision'];

  @Column({ type: 'varchar', length: 16, nullable: true })
  guardGate!: RunStep['guardGate'];

  @Column({ type: 'jsonb', default: () => "'[]'" })
  slowQueries!: RunStep['slowQueries'];
}
