import type {
  ConversationEvent,
  ConversationEventPayload,
  ConversationEventType,
} from '@/shared/types/conversation-event';

export interface AppendEventInput {
  /** 预先给定的行 id(turn 锚点:作业的 turnId 在排队时已发给客户端,入日志时必须原样落)。 */
  id?: string;
  type: ConversationEventType;
  runId?: string | null;
  payload: ConversationEventPayload;
}

/** 历史快照与轮次列表只覆盖最近这么多轮(基线 conversation §4.3):超长会话的读取量以此封顶。 */
export const HISTORY_WINDOW_TURNS = 50;

export interface ConversationEventRepositoryPort {
  /** 追加(会话级 advisory-lock 序号分配;批内递增)。 */
  append(
    conversationId: string,
    events: AppendEventInput[],
  ): Promise<ConversationEvent[]>;

  /** 取会话级 advisory xact lock(与 seq 分配同一把)——截断等需要与事件追加串行化的事务用。 */
  acquireConversationLock(conversationId: string): Promise<void>;

  findByConversationId(conversationId: string): Promise<ConversationEvent[]>;

  /** 最近 turns 轮(以用户提问计)起的行,seq 升序;不足 turns 轮即全量。 */
  findRecentByConversation(
    conversationId: string,
    turns?: number,
  ): Promise<ConversationEvent[]>;

  findByRunId(
    conversationId: string,
    runId: string,
  ): Promise<ConversationEvent[]>;

  /** 删除 seq ≥ 起点的行(rewind/truncate),返回删除数。 */
  deleteFromSeq(conversationId: string, seq: number): Promise<number>;

  /** 批量会话统计(/resume 列表):user_input 计数 + 最新 user_input 预览。 */
  statsForConversations(
    conversationIds: string[],
  ): Promise<Map<string, { count: number; lastUserMessage: string | null }>>;
}
