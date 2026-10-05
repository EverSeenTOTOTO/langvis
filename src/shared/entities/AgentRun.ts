import type { AgentRun as AgentRunType } from '@/shared/types/entities';
import type { RunStatus } from '@/shared/types/agent';
import type { EnrichedEvent } from '@/shared/types/events';

/** 持久化形态:tools + 已 parse 的 runtimeConfig(键结构见 config-fragment 体系)。 */
export interface RunConfigSnapshot {
  tools: string[];
  runtimeConfig: Record<string, unknown>;
}

import {
  BeforeInsert,
  Column,
  Entity,
  Index,
  PrimaryColumn,
  VersionColumn,
} from 'typeorm';
import { generateId } from '@/shared/utils';

export { RunStatus };

@Entity('agent_runs')
export class AgentRunEntity implements AgentRunType {
  @PrimaryColumn('varchar', { length: 16 })
  id!: string;

  @BeforeInsert()
  generateId(): void {
    if (!this.id) {
      this.id = generateId('run');
    }
  }

  @Column({ type: 'varchar', length: 32 })
  @Index()
  status!: RunStatus;

  /** 事实源 —— 投影 (content/steps) 由 projectRun 派生，不持久化投影结果 */
  @Column({ type: 'jsonb', nullable: true })
  events!: EnrichedEvent[] | null;

  @Column({ type: 'jsonb', nullable: true })
  config!: RunConfigSnapshot | null;

  @Column({ type: 'timestamp', default: () => 'CURRENT_TIMESTAMP' })
  startedAt!: Date;

  @Column({ type: 'timestamp', nullable: true })
  completedAt!: Date | null;

  /** 乐观锁版本列——并发的终态写（executor finalize vs 终止标记）靠它检测覆盖。 */
  @VersionColumn()
  version!: number;
}
