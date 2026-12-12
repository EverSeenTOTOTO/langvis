import type { MessageAttachment } from './entities';
import type { RunStatus } from './agent';

// 会话事件日志——唯一事实源,消息/上下文/气泡全是其投影;类型即一等判别,无 meta 暗号。
// 写入者全在 conv 侧(start-chat/投影器/conv-fold/激活/reconciler);agent 只发 CQRS 事件。

export type ConversationEventType =
  | 'user_input' // 用户输入(turn 锚点,id 即 turnId)
  | 'assistant_output' // LLM 轮次定稿全文(原始工具调用信封,含末轮 response_user)
  | 'tool_result' // Observation 回灌(与工作集 push 逐字一致)
  | 'run_started' // run 生命周期开(每 runId 至多一条,部分唯一索引保证)
  | 'run_ended' // run 生命周期终(每 runId 至多一条;幂等取代乐观锁)
  | 'run_snapshot' // run 内折叠快照(七字段)
  | 'compact' // 会话级折叠摘要 C(覆盖其前 tail)
  | 'context'; // 激活注入的 <session-context>

export interface UserInputPayload {
  content: string;
  attachments?: MessageAttachment[] | null;
  /** @file 引用展开产物(展开在持久化步完成——queued turn 同样展开)。 */
  files?: string | null;
}

export interface AssistantOutputPayload {
  content: string;
}

export interface ToolResultPayload {
  observation: string;
}

export interface RunEndedPayload {
  status: RunStatus;
  reason?: string;
}

export interface ContentPayload {
  content: string;
}

export type ConversationEventPayload =
  | UserInputPayload
  | AssistantOutputPayload
  | ToolResultPayload
  | RunEndedPayload
  | ContentPayload
  | Record<string, never>;

/** 子 agent 事件进同一会话日志:runId=子 run,parentRunId=父 run;会话可见规则 = parentRunId IS NULL。 */
export interface ConversationEvent {
  id: string;
  conversationId: string;
  /** 会话内单调序号(advisory-lock 分配)。 */
  seq: number;
  type: ConversationEventType;
  runId?: string | null;
  parentRunId?: string | null;
  payload: ConversationEventPayload;
  at: Date;
}
