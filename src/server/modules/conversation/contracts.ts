// BC 公共面:命令/事件契约 + 对外领域面
export { configSchema } from './domain/config';

import { Command, Query } from '@nestjs/cqrs';
import type { Conversation } from '@/shared/types/entities';
import type { MessageAttachment } from '@/shared/types/entities';
import type { ConversationConfig } from '@/server/modules/conversation/domain/config';
import { Role } from '@/shared/entities/Message';
import type { Transport } from '@/shared/transport';
import type { StreamFrame } from '@/shared/types/events';

export class ConversationActivateCommand extends Command<unknown> {
  constructor(
    readonly conversationId: string,
    readonly userId: string,
    readonly transport?: Transport<StreamFrame>,
  ) {
    super();
  }
}

export class CreateConversationCommand extends Command<Conversation> {
  constructor(
    readonly name: string,
    readonly userId: string,
    readonly config?: Record<string, any> | null,
    readonly groupId?: string | null,
    readonly groupName?: string,
    readonly workspacePath?: string | null,
  ) {
    super();
  }
}

export class CancelChatCommand extends Command<void> {
  constructor(
    readonly conversationId: string,
    readonly messageId?: string,
    readonly reason: string = 'Cancelled by user',
  ) {
    super();
  }
}

export class ConversationUpdateCommand extends Command<Conversation> {
  constructor(
    readonly conversationId: string,
    readonly userId: string,
    readonly name: string,
    readonly config?: Record<string, any> | null,
    readonly groupId?: string | null,
    readonly groupName?: string | null,
  ) {
    super();
  }
}

export class StartChatCommand extends Command<{ assistantId: string }> {
  constructor(
    readonly conversationId: string,
    readonly userMessage: {
      role: Role;
      content: string;
      attachments?: MessageAttachment[] | null;
      meta?: Record<string, any> | null;
    },
    readonly userId: string,
    readonly assistantId?: string,
  ) {
    super();
  }
}

/** 截断会话到某条消息之前：删除该消息及之后所有消息（含折叠 summary），重置 ctx.messages。重发走常规发送路径。 */
export class TruncateConversationCommand extends Command<void> {
  constructor(
    readonly conversationId: string,
    readonly messageId: string,
    readonly userId: string,
  ) {
    super();
  }
}

export class GetSessionStateQuery extends Query<unknown> {
  constructor(readonly conversationId: string) {
    super();
  }
}

export class GetMessagesQuery extends Query<unknown> {
  constructor(readonly conversationId: string) {
    super();
  }
}

export class GetConversationsByWorkspaceQuery extends Query<Conversation[]> {
  constructor(
    readonly workspacePath: string,
    readonly userId: string,
  ) {
    super();
  }
}

/** 取任意 run（含子 agent run）的投影视图——live（父 session 缓冲）优先、repo 回落。 */
export class GetRunViewQuery extends Query<unknown> {
  constructor(readonly runId: string) {
    super();
  }
}

import type { LlmMessage, Message } from '@/shared/types/entities';

// conv→agent：turn 已启动（agent 据此驱动 run）。保留 DomainEvent 形状。
export class TurnInitiated {
  readonly type = 'turn_initiated' as const;
  readonly occurredAt = Date.now();

  constructor(
    readonly aggregateId: string,
    readonly payload: TurnInitiatedPayload,
  ) {}
}

// conv→agent：会话已释放（SSE 断开/idle 清扫）——agent 侧清理会话级运行态（如后台 bash 任务）。
export class ConversationDisposed {
  readonly type = 'conversation_disposed' as const;
  readonly occurredAt = Date.now();

  constructor(readonly aggregateId: string) {}
}

export interface TurnInitiatedPayload {
  conversationId: string;
  assistantMessage: Message;
  // 会话解析后的运行时配置，agent 直接复用。contextSize 由各消费者按需派生，不透传。
  runtimeConfig: ConversationConfig;
  /** 会话有效历史（LLM-ready，conv turn-start transform/projection 产物）—— agent 直接作种子，不再回调 conv。 */
  effectiveHistory: LlmMessage[];
  /** 本 turn 的 workDir（= conversation.workspacePath，CLI cwd / web 临时 /tmp）；conv 解析一次，agent 直接用，不再回调。 */
  workDir: string;
}

// Run* 领域事件契约（RunStarted / RunEvent / CancelRun / RunCompleted）归 agent 模块所有，
// 见 @/server/modules/agent/contracts.ts——agent 拥有并外发，conv 按需 import。

export type { ConversationConfig } from './domain/config';
