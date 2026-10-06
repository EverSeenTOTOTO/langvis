import type { Message, MessageAttachment } from '@/shared/types/entities';
import {
  BeforeInsert,
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryColumn,
} from 'typeorm';
import type { ConversationEntity } from './Conversation';
import { Role } from '@/shared/types/entities';
import { generateId } from '@/shared/utils';

export { Message, Role };

@Index('idx_messages_conversation_created', ['conversationId', 'createdAt'])
@Index('idx_messages_conversation_seq', ['conversationId', 'seq'], {
  unique: true,
})
@Entity('messages')
export class MessageEntity implements Message {
  @PrimaryColumn('varchar', { length: 16 })
  id!: string;

  @BeforeInsert()
  generateId(): void {
    if (!this.id) {
      this.id = generateId('msg');
    }
  }

  @Column({
    type: 'enum',
    enum: Role,
  })
  role!: Role;

  @Column({ type: 'text' })
  content!: string;

  @Column({ type: 'json', nullable: true })
  attachments!: MessageAttachment[] | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  parentId!: string | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  @Index()
  agentRunId!: string | null;

  @Column({ type: 'jsonb', nullable: true })
  meta!: Record<string, any> | null;

  // 会话内单调序号（排序键）；pg bigint 驱动返回 string，from 转 number。
  @Column({
    type: 'bigint',
    transformer: {
      to: (v: number | null) => v,
      from: (v: string | number | null) => (v == null ? v : Number(v)),
    },
  })
  seq!: number;

  @Column({ type: 'timestamp', default: () => 'CURRENT_TIMESTAMP' })
  createdAt!: Date;

  @Column({ type: 'varchar', length: 16 })
  conversationId!: string;

  @ManyToOne('ConversationEntity', 'messages', {
    onDelete: 'CASCADE',
  })
  @JoinColumn({ name: 'conversationId' })
  conversation!: ConversationEntity;
}
