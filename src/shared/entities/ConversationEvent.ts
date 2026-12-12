import { BeforeInsert, Column, Entity, Index, PrimaryColumn } from 'typeorm';
import type {
  ConversationEvent,
  ConversationEventPayload,
  ConversationEventType,
} from '@/shared/types/conversation-event';
import { generateId } from '@/shared/utils';

export { ConversationEvent };

@Entity('conversation_events')
@Index('idx_conversation_events_seq', ['conversationId', 'seq'], {
  unique: true,
})
@Index('idx_conversation_events_type', ['conversationId', 'type'])
export class ConversationEventEntity implements ConversationEvent {
  @PrimaryColumn('varchar', { length: 16 })
  id!: string;

  @BeforeInsert()
  generateId(): void {
    if (!this.id) {
      this.id = generateId('evt');
    }
  }

  @Column({ type: 'varchar', length: 16 })
  conversationId!: string;

  // pg bigint 驱动返回 string，from 转 number。
  @Column({
    type: 'bigint',
    transformer: {
      to: (v: number | null) => v,
      from: (v: string | number | null) => (v == null ? v : Number(v)),
    },
  })
  seq!: number;

  @Column({ type: 'varchar', length: 32 })
  type!: ConversationEventType;

  @Column({ type: 'varchar', length: 16, nullable: true })
  runId!: string | null;

  @Column({ type: 'varchar', length: 16, nullable: true })
  parentRunId!: string | null;

  @Column({ type: 'jsonb' })
  payload!: ConversationEventPayload;

  @Column({ type: 'timestamp', default: () => 'now()' })
  at!: Date;
}
