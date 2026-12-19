import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import type { RunModelCall } from '@/shared/types/observability';

export { RunModelCall };

@Entity('run_model_calls')
@Index('idx_run_model_calls_run', ['runId'])
@Index('idx_run_model_calls_conversation', ['conversationId', 'createdAt'])
@Index('idx_run_model_calls_created', ['createdAt'])
@Index('idx_run_model_calls_model', ['modelId', 'createdAt'])
export class RunModelCallEntity implements RunModelCall {
  @PrimaryColumn('varchar', { length: 16 })
  id!: string;

  /** 运行之外的调用（如语音转写接口）为空。 */
  @Column({ type: 'varchar', length: 16, nullable: true })
  runId!: string | null;

  @Column({ type: 'integer', nullable: true })
  stepSeq!: number | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  conversationId!: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  traceId!: string | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  toolCallId!: string | null;

  @Column({ type: 'varchar', length: 16 })
  kind!: RunModelCall['kind'];

  @Column({ type: 'varchar', length: 64 })
  providerId!: string;

  @Column({ type: 'varchar', length: 128 })
  modelId!: string;

  @Column({ type: 'varchar', length: 128, nullable: true })
  responseId!: string | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  finishReason!: string | null;

  @Column({ type: 'integer', default: 1 })
  attempts!: number;

  @Column({ type: 'integer', nullable: true })
  promptTokens!: number | null;

  @Column({ type: 'integer', nullable: true })
  completionTokens!: number | null;

  @Column({ type: 'integer', nullable: true })
  cachedTokens!: number | null;

  @Column({ type: 'integer', nullable: true })
  estPromptTokens!: number | null;

  @Column({ type: 'integer', nullable: true })
  estCompletionTokens!: number | null;

  @Column({ type: 'varchar', length: 16 })
  usageSource!: RunModelCall['usageSource'];

  @Column({ type: 'integer', nullable: true })
  ttftMs!: number | null;

  @Column({ type: 'integer' })
  durationMs!: number;

  @Column({ type: 'varchar', length: 8 })
  status!: RunModelCall['status'];

  @Column({ type: 'varchar', length: 32, nullable: true })
  errorCode!: string | null;

  @Column({ type: 'jsonb', nullable: true })
  units!: Record<string, number> | null;

  @Column({ type: 'timestamp' })
  createdAt!: Date;
}
