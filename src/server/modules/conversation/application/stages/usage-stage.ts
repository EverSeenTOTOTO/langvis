import { Inject } from '@nestjs/common';
import type {
  ContextStage,
  StageTarget,
  StageEvent,
} from '@/server/shared/context';
import { assembleContext } from '@/server/shared/context';
import type { ConversationEvent } from '@/shared/types/conversation-event';
import {
  estimateTokens,
  type ContextUsage,
} from '@/server/utils/estimateTokens';
import type { ModelRegistryPort } from '@/server/infrastructure/model-registry.port';
import { MODEL_REGISTRY_PORT } from '@/server/infrastructure/model-registry.port';
import Logger from '@/server/utils/logger';

/** 有效历史用量:与种子装配同一投影(assembleContext,含 compact 覆盖窗口与 detail/summary)。 */
export function computeContextUsage(
  events: ConversationEvent[],
  contextSize: number,
): ContextUsage {
  return {
    used: estimateTokens(assembleContext(events, { contextSize })),
    total: contextSize,
  };
}

export class UsageStage implements ContextStage {
  readonly id = 'usage';
  readonly phase = ['activated', 'turn-end'] as const;
  private readonly logger = Logger.child({ source: 'UsageStage' });

  constructor(
    @Inject(MODEL_REGISTRY_PORT)
    private readonly modelRegistry: ModelRegistryPort,
  ) {}

  async *apply(target: StageTarget): AsyncGenerator<StageEvent, void> {
    if (target.kind !== 'conv') return;
    const ctx = target;
    const total = this.modelRegistry.resolveContextSize(ctx.runtimeConfig);
    const { used } = computeContextUsage(ctx.events, total);
    this.logger.debug(
      `conversation_usage (conv ${ctx.conversationId}): used=${used} total=${total}`,
    );
    yield { type: 'conversation_usage', used, total };
  }
}
