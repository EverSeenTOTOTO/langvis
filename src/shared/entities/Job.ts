import { Column, Entity, Index, PrimaryColumn } from 'typeorm';
import type { Job, JobPayload, JobStatus } from '@/shared/types/job';

export { Job };

// id/createdAt/startedAt/finishedAt 全部由应用层给值(与事件行同纪律:库的 now() 是库时钟,差一个时区);
// 索引由迁移 1788134400006 / 1788134400010 建,此处仅声明形状。
@Entity('jobs')
@Index('idx_jobs_one_running_per_conv', ['conversationId'], {
  unique: true,
  where: `"status" = 'running'`,
})
@Index('idx_jobs_client_request', ['conversationId', 'clientRequestId'], {
  unique: true,
  where: `"clientRequestId" IS NOT NULL`,
})
@Index('idx_jobs_pending', ['conversationId', 'createdAt'], {
  where: `"status" = 'pending'`,
})
@Index('idx_jobs_turn', ['turnId', 'attempt'])
@Index('idx_jobs_conversation', ['conversationId'])
@Index('idx_jobs_trace', ['traceId'])
@Index('idx_jobs_one_active_per_turn', ['turnId'], {
  unique: true,
  where: `"status" IN ('pending', 'running')`,
})
export class JobEntity implements Job {
  @PrimaryColumn('varchar', { length: 16 })
  id!: string;

  @Column({ type: 'varchar', length: 16 })
  conversationId!: string;

  /** turn 锚 = user_input 事件 id(认领时才落日志,故无外键;rewind 显式删 job)。 */
  @Column({ type: 'varchar', length: 16 })
  turnId!: string;

  @Column({ type: 'jsonb', nullable: true })
  payload!: JobPayload | null;

  @Column({ type: 'int', default: 1 })
  attempt!: number;

  @Column({ type: 'varchar', length: 16, default: 'pending' })
  status!: JobStatus;

  @Column({ type: 'text', nullable: true })
  reason!: string | null;

  @Column({ type: 'varchar', length: 64, nullable: true })
  owner!: string | null;

  @Column({ type: 'timestamp', nullable: true })
  leaseExpiresAt!: Date | null;

  @Column({ type: 'boolean', default: false })
  cancelRequested!: boolean;

  @Column({ type: 'varchar', length: 64, nullable: true })
  clientRequestId!: string | null;

  @Column({ type: 'int', nullable: true })
  ttftMs!: number | null;

  /** 创建它的请求的追踪标识——作业拉起的运行与日志凭它接上链路；非请求路径建的作业为空。 */
  @Column({ type: 'varchar', length: 64, nullable: true })
  traceId!: string | null;

  @Column({ type: 'varchar', length: 128, nullable: true })
  upstreamResponseId!: string | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  errorCode!: string | null;

  @Column({ type: 'timestamp' })
  createdAt!: Date;

  @Column({ type: 'timestamp', nullable: true })
  startedAt!: Date | null;

  @Column({ type: 'timestamp', nullable: true })
  finishedAt!: Date | null;
}
