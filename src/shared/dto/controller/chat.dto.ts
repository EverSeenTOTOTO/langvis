import { Role } from '@/shared/types/entities';
import type { MessageAttachment } from '@/shared/types/entities';
import { BaseDto, dto } from '../base';

export interface InitSSERequest {
  conversationId: string;
}

@dto<InitSSERequest>({
  type: 'object',
  properties: {
    conversationId: { type: 'string' },
  },
  required: ['conversationId'],
  additionalProperties: false,
})
export class InitSSERequestDto extends BaseDto implements InitSSERequest {
  conversationId!: string;
}

export interface CancelMessageRequest {
  reason?: string;
}

@dto<CancelMessageRequest>({
  type: 'object',
  properties: {
    reason: { type: 'string', nullable: true },
  },
})
export class CancelMessageRequestDto
  extends BaseDto
  implements CancelMessageRequest
{
  reason?: string;
}

export interface CancelChatRequest {
  /** 全可选:CLI 取消发空 body(路径已键控会话);per-message 取消经 path 传 messageId。 */
  conversationId?: string;
  messageId?: string;
  reason?: string;
}

// @ts-expect-error ajv JSONSchemaType 对全可选 payload 的 required 推断不收敛
@dto<CancelChatRequest>({
  type: 'object',
  properties: {
    conversationId: { type: 'string' },
    messageId: { type: 'string' },
    reason: { type: 'string', nullable: true },
  },
  additionalProperties: false,
})
export class CancelChatRequestDto extends BaseDto implements CancelChatRequest {
  conversationId?: string;
  messageId?: string;
  reason?: string;
}

export interface CancelChatResponse {
  success: boolean;
}

export interface StartChatRequest {
  conversationId: string;
  role: Role;
  content: string;
  attachments?: MessageAttachment[];
  /** 客户端幂等键:弱网重发/连点时同一键只生成一次(同会话内唯一)。 */
  clientRequestId?: string;
}

@dto<StartChatRequest>({
  type: 'object',
  properties: {
    conversationId: { type: 'string' },
    role: { type: 'string', enum: Object.values(Role) as Role[] },
    content: { type: 'string' },
    attachments: {
      type: 'array',
      nullable: true,
      items: { type: 'object' } as any,
    },
    clientRequestId: { type: 'string', nullable: true } as any,
  },
  required: ['conversationId', 'role', 'content'],
  additionalProperties: false,
})
export class StartChatRequestDto extends BaseDto implements StartChatRequest {
  conversationId!: string;
  role!: Role;
  content!: string;
  attachments?: MessageAttachment[];
  clientRequestId?: string;
}

export interface StartChatResponse {
  success: boolean;
  messageId: string;
}
