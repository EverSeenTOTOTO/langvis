import { Inject } from '@nestjs/common';
import type {
  ContextStage,
  StageTarget,
  StageEvent,
} from '@/server/shared/context';
import { projectToLlmMessages } from '@/server/modules/conversation/application/service/history-projection';
import type { Message } from '@/shared/types/entities';
import {
  estimateTokens,
  type ContextUsage,
} from '@/server/utils/estimateTokens';
import type { ModelRegistryPort } from '@/server/infrastructure/model-registry.port';
import { MODEL_REGISTRY_PORT } from '@/server/infrastructure/model-registry.port';
import Logger from '@/server/utils/logger';

/** 有效历史用量：与种子装配同一投影（detail/summary 视图不双计，含 system 前缀）。 */
export function computeContextUsage(
  messages: Message[],
  contextSize: number,
): ContextUsage {
  return {
    used: estimateTokens(projectToLlmMessages(messages, contextSize)),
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
    const { used } = computeContextUsage(ctx.messages, total);
    this.logger.debug(
      `conversation_usage (conv ${ctx.conversationId}): used=${used} total=${total}`,
    );
    yield { type: 'conversation_usage', used, total };
  }
}
