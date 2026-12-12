import type {
  ConversationEvent,
  ConversationEventPayload,
  ConversationEventType,
} from '@/shared/types/conversation-event';

export interface AppendEventInput {
  type: ConversationEventType;
  runId?: string | null;
  parentRunId?: string | null;
  payload: ConversationEventPayload;
}

export interface ConversationEventRepositoryPort {
  /** 追加(会话级 advisory-lock 序号分配;批内递增)。重复 run_started/run_ended 撞部分唯一索引抛错——调用方吞。 */
  append(
    conversationId: string,
    events: AppendEventInput[],
  ): Promise<ConversationEvent[]>;

  findByConversationId(conversationId: string): Promise<ConversationEvent[]>;

  findByRunId(
    conversationId: string,
    runId: string,
  ): Promise<ConversationEvent[]>;

  /** 开口 run(有 run_started 无 run_ended)——boot sweep 与孤儿对账用。 */
  findOpenRuns(): Promise<
    Array<{ conversationId: string; runId: string; parentRunId: string | null }>
  >;

  /** 删除 seq ≥ 起点的行(rewind/truncate),返回删除数。 */
  deleteFromSeq(conversationId: string, seq: number): Promise<number>;

  /** 批量会话统计(/resume 列表):user_input 计数 + 最新 user_input 预览。 */
  statsForConversations(
    conversationIds: string[],
  ): Promise<Map<string, { count: number; lastUserMessage: string | null }>>;
}
