// 会话运行时上下文契约:ConversationSession 即 ctx(无 wrapper),仅经此窄接口暴露会话状态。
import type { StreamFrame } from '@/shared/types/events';
import type { ConversationEvent } from '@/shared/types/conversation-event';
import type { ConversationConfig } from '@/server/modules/conversation/contracts';
import type { StagePlan } from '@/server/shared/context';

export interface ConversationContext {
  readonly conversationId: string;
  /** 事件日志内存镜像(append-only):stages 与种子装配经 assembler 读它。 */
  events: ConversationEvent[];
  readonly runtimeConfig: ConversationConfig;
  readonly stages: StagePlan;
}

export type { StreamFrame };
