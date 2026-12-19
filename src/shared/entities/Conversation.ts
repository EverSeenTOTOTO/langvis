import type { Conversation } from '@/shared/types/entities';
import {
  BeforeInsert,
  Column,
  Entity,
  Index,
  ManyToOne,
  PrimaryColumn,
} from 'typeorm';
import { generateId } from '@/shared/utils';
import { UserEntity } from './User';

export { Conversation };

// 会话没有分组:按用户与工作目录组织,同目录的会话靠 (userId, workspacePath) 列出。
@Index('idx_conversations_user_workspace', ['userId', 'workspacePath'])
@Entity('conversations')
export class ConversationEntity implements Conversation {
  @PrimaryColumn('varchar', { length: 16 })
  id!: string;

  @BeforeInsert()
  generateId(): void {
    if (!this.id) {
      this.id = generateId('conv');
    }
  }

  @Column({ type: 'varchar', length: 255 })
  name!: string;

  @Column({ type: 'json', nullable: true })
  config!: Record<string, any> | null;

  @Column({ type: 'uuid' })
  userId!: string;

  @Column({ type: 'varchar', length: 1024, nullable: true })
  workspacePath!: string | null;

  /** 会话来源——任务类别的第一个属性：cli / web / email。 */
  @Column({ type: 'varchar', length: 16 })
  source!: Conversation['source'];

  // 应用层给值(CLAUDE.md 的时间戳纪律):库默认 now() 是库时钟,与作业行里应用给的时间差一个时区
  @Column('timestamp')
  createdAt!: Date;

  @ManyToOne(() => UserEntity)
  user!: typeof UserEntity;
}
