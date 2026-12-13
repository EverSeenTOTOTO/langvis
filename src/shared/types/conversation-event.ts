import type { MessageAttachment } from './entities';
import type { JobTerminalStatus } from './job';

// 会话事件日志——唯一事实源,消息/上下文/气泡全是其投影;类型即一等判别,无 meta 暗号。
// 写入方:用户发消息(startTurn)、作业运行器(完整轮次/半截/终态)、会话折叠、激活。

export type ConversationEventType =
  | 'user_input' // 用户输入(turn 锚点,id 即 turnId)
  | 'assistant_output' // LLM 轮次定稿全文(原始工具调用信封,含末轮 response_user)
  | 'tool_result' // Observation 回灌(与工作集 push 逐字一致)
  | 'run_snapshot' // run 内折叠快照(七字段)
  | 'compact' // 会话级折叠摘要 C(覆盖其前 tail)
  | 'context' // 激活注入的 <session-context>
  | 'assistant_partial' // 中断/失败/取消时在途轮次的半截文本(保留作历史与中断标记)
  | 'turn_ended'; // turn 的 attempt 终态(状态机不可逆;重试产生新的 attempt)

export interface UserInputPayload {
  content: string;
  attachments?: MessageAttachment[] | null;
  /** @file 引用展开产物(展开在持久化步完成——排队 turn 同样展开)。 */
  files?: string | null;
}

export interface AssistantOutputPayload {
  content: string;
  /** 上游响应 id(attempt 至多派发一次的对账凭据)。 */
  responseId?: string;
}

export interface ToolResultPayload {
  observation: string;
}

export interface ContentPayload {
  content: string;
}

export interface AssistantPartialPayload {
  content: string;
}

export interface TurnEndedPayload {
  status: JobTerminalStatus;
  attempt: number;
  /** 本 attempt 的 job id——assembler 据此只取该 attempt 的轮次与半截。 */
  jobId: string;
  reason?: string;
}

export type ConversationEventPayload =
  | UserInputPayload
  | AssistantOutputPayload
  | ToolResultPayload
  | ContentPayload
  | AssistantPartialPayload
  | TurnEndedPayload
  | Record<string, never>;

export interface ConversationEvent {
  id: string;
  conversationId: string;
  /** 会话内单调序号(advisory-lock 分配)。 */
  seq: number;
  type: ConversationEventType;
  /** 产出该行的作业 id(轮次/快照/半截/终态带;用户输入、折叠、激活不带)。 */
  runId?: string | null;
  payload: ConversationEventPayload;
  at: Date;
}
