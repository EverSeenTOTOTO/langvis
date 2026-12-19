import type { ConversationSource } from '@/shared/types/observability';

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
  userId: string;
  createdAt: Date;
  workspacePath?: string | null;
  /** 会话来源：CLI 传工作目录、网页端由系统生成临时目录、邮件归档（可观测性基线 §3 任务类别）。 */
  source: ConversationSource;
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
