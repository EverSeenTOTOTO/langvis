import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import type { RunCompaction } from '@/shared/types/observability';

export { RunCompaction };

// cutSeq 是对话事件的 seq（bigint）：pg 驱动回字符串，这里与 ConversationEvent 同样转回数字。
const bigintTransformer = {
  to: (value?: number | null): string | null =>
    value === undefined || value === null ? null : String(value),
  from: (value?: string | null): number | null =>
    value === undefined || value === null ? null : Number(value),
};

@Entity('run_compactions')
@Index('idx_run_compactions_run', ['runId'])
export class RunCompactionEntity implements RunCompaction {
  @PrimaryColumn('varchar', { length: 16 })
  id!: string;

  @Column({ type: 'varchar', length: 16 })
  runId!: string;

  @Column({ type: 'integer' })
  stepSeq!: number;

  @Column({ type: 'varchar', length: 16 })
  scope!: string;

  @Column({ type: 'bigint', transformer: bigintTransformer })
  cutSeq!: number;

  @Column({ type: 'integer' })
  beforeTokens!: number;

  @Column({ type: 'integer' })
  afterTokens!: number;

  @Column({ type: 'text', nullable: true })
  archivePath!: string | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  modelCallId!: string | null;

  @Column({ type: 'integer' })
  durationMs!: number;

  @Column({ type: 'timestamp' })
  createdAt!: Date;
}
