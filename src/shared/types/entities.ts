import type { RunStatus } from './agent';
import type { ReActStep } from './render';
import type { EnrichedEvent } from './events';

/** 持久化形态:tools + 已 parse 的 runtimeConfig(键结构见 config-fragment 体系)。 */
export interface RunConfigSnapshot {
  tools: string[];
  runtimeConfig: Record<string, unknown>;
}

export enum Role {
  SYSTEM = 'system',
  USER = 'user',
  ASSIST = 'assistant',
}

export interface MessageAttachment {
  filename: string;
  url: string;
  mimeType: string;
  size?: number;
}

// 消息子类别判别键（meta.kind）：'context' 注入 / 'compact' 压缩摘要 / 'run_action'+'run_observation' 轮次工件 /
// 'run_snapshot' run 内折叠快照 / 'files' @file 展开合成行；带 kind 即脚手架，隐藏出时间线。
export type MessageKind =
  | 'context'
  | 'compact'
  | 'run_action'
  | 'run_observation'
  | 'run_snapshot'
  | 'files';

export type Message = {
  id: string;
  role: Role;
  content: string;
  attachments?: MessageAttachment[] | null;
  parentId?: string | null;
  agentRunId?: string | null;
  /** Merged from agent_runs for assistant messages — not a Message DB column */
  steps?: ReActStep[] | null;
  /** Merged from agent_runs for assistant messages — not a Message DB column */
  status?: RunStatus | null;
  /** Re-derived from run events, not a Message DB column */
  audio?: { filePath: string; voice?: string } | null;
  meta?: Record<string, unknown> | null;
  /** 会话内单调序号（DB 列）；合成行（如 @file 展开）无 seq。 */
  seq?: number;
  createdAt: Date;
  conversationId: string;
  loading?: boolean;
};

export type AgentRun = {
  id: string;
  status: RunStatus;
  /** 事实源 —— content/steps 由 projectRun 派生 */
  events: EnrichedEvent[] | null;
  config: RunConfigSnapshot | null;
  startedAt: Date;
  completedAt: Date | null;
};

export type LlmMessage = {
  role: Role | 'system' | 'user' | 'assistant';
  content: string;
  attachments?: MessageAttachment[] | null;
  /** content 已是工具调用信封（轮次明细行）——restoreReactMessage 跳过 response_user 包装。 */
  raw?: boolean;
};

export type Conversation = {
  id: string;
  name: string;
  config: Record<string, any> | null;
  groupId: string;
  order: number;
  userId: string;
  createdAt: Date;
  workspacePath?: string | null;
  messages?: Message[];
  group?: ConversationGroup;
};

export type ConversationGroup = {
  id: string;
  name: string;
  order: number;
  userId: string;
  createdAt: Date;
  conversations?: Conversation[];
};

export type User = {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  image?: string | null;
  createdAt: Date;
  updatedAt: Date;
};
