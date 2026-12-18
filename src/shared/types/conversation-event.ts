import type { MessageAttachment } from './entities';
import type { JobTerminalStatus } from './job';

// 会话事件日志——唯一事实源,消息/上下文/气泡全是其投影;类型即一等判别,无 meta 暗号。
// 写入方:用户发消息(认领)、作业运行器(落库工件:轮次/工具结果/summary)、终态事务、激活。

export type ConversationEventType =
  | 'user_input' // 用户输入(turn 锚点,id 即 turnId)
  | 'assistant_output' // LLM 轮次定稿全文(原始工具调用信封,含末轮 response_user)
  | 'tool_result' // Observation 回灌(与模型所见逐字一致;含解析错误提示、空响应 nudge)
  | 'resource' // 加载记录:模型调 load 取回的资源句柄;正文不落库,渲染时按句柄现取
  | 'compact' // 压缩产出的 summary 行:cut 之前的行被它覆盖
  | 'context' // 旧数据:首激活时写入的会话环境快照,不再写入(环境由前缀现算),投影时忽略
  | 'assistant_partial' // 中断/失败/取消时在途轮次的半截文本(保留作历史与中断标记)
  | 'turn_ended' // turn 的 attempt 终态(状态机不可逆;重试产生新的 attempt)
  | 'run_snapshot'; // 旧数据:压缩改造前的轮内快照行,不再写入,投影时忽略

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
  /** 产出该结果的工具名；旧行可能没有。 */
  tool?: string;
  /** 结构化摘要(工具自述,如 bash 的 {cmd, exitCode});执行账本据此汇总,失败带 failed: true。 */
  digest?: ToolDigest;
}

export type ToolDigest = Record<string, string | number | boolean>;

/** 加载记录:只记句柄(skill:<id> / tool:<id>),正文由视图按句柄现取。 */
export interface ResourcePayload {
  handle: string;
}

export interface ContentPayload {
  content: string;
}

/** compact 行(压缩产出的 summary)。 */
export interface CompactPayload {
  /** 所有用户提问原文 + 状态快照 + 归档指引。 */
  content: string;
  /** 视图只渲染 seq ≥ cut 的行;缺省(旧行)= 本行 seq + 1。 */
  cut?: number;
  /** 被覆盖部分的原文归档(workDir 相对路径),模型可 rg 回查。 */
  archivePath?: string;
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
  | ResourcePayload
  | CompactPayload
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
