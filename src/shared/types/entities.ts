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
  groupId: string;
  order: number;
  userId: string;
  createdAt: Date;
  workspacePath?: string | null;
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
