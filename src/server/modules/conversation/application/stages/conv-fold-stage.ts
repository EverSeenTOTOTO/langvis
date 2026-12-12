import { Inject } from '@nestjs/common';
import type {
  ContextStage,
  StageTarget,
  StageEvent,
} from '@/server/shared/context';
import { assembleContext, SNAPSHOT_PROMPT } from '@/server/shared/context';
import { fold } from '@/server/shared/compaction';
import { LLM_PORT } from '@/server/infrastructure/llm/llm.tokens';
import type { LlmPort } from '@/server/shared/llm.port';
import type { ModelRegistryPort } from '@/server/infrastructure/model-registry.port';
import { MODEL_REGISTRY_PORT } from '@/server/infrastructure/model-registry.port';
import { CONVERSATION_EVENT_REPOSITORY } from '@/server/modules/conversation/conversation.di-tokens';
import type { ConversationEventRepositoryPort } from '@/server/modules/conversation/domain/port/conversation-event.repository.port';
import { estimateTokens } from '@/server/utils/estimateTokens';
import Logger from '@/server/utils/logger';

/** 会话域折叠（turn-end）：高阈、折叠为结构化快照 C。C 落事件日志(append-only),投影按 seq 覆盖其前历史。 */
export class ConvFoldStage implements ContextStage {
  readonly id = 'conv-fold';
  readonly phase = 'turn-end' as const;
  private readonly logger = Logger.child({ source: 'ConvFoldStage' });

  constructor(
    @Inject(CONVERSATION_EVENT_REPOSITORY)
    private readonly eventRepo: ConversationEventRepositoryPort,
    @Inject(MODEL_REGISTRY_PORT)
    private readonly modelRegistry: ModelRegistryPort,
    @Inject(LLM_PORT) private readonly llm: LlmPort,
  ) {}

  async *apply(target: StageTarget): AsyncGenerator<StageEvent, void> {
    if (target.kind !== 'conv') return;
    const ctx = target;

    const contextSize = this.modelRegistry.resolveContextSize(
      ctx.runtimeConfig,
    );
    if (!contextSize) {
      this.logger.debug(
        `context size unresolvable, skipped (conv ${ctx.conversationId})`,
      );
      return;
    }
    const convFold = ctx.runtimeConfig.context?.convFold;
    if (!convFold) {
      this.logger.debug(`convFold off, skipped (conv ${ctx.conversationId})`);
      return;
    }

    // 用量与种子装配同源(assembleContext——compact 覆盖窗口 + detail/summary 视图)。
    const messages = assembleContext(ctx.events, { contextSize });
    const used = estimateTokens(messages);
    const limit = contextSize * convFold.threshold;
    if (used <= limit) {
      this.logger.debug(
        `below fold threshold, skipped (conv ${ctx.conversationId}): used=${used} ≤ limit=${Math.round(limit)}`,
      );
      return;
    }

    this.logger.info(
      `History over fold threshold (${used}/${contextSize}) — folding`,
    );

    const content = await fold({
      llm: this.llm,
      messages,
      windowSize: convFold.windowSize,
      signal: new AbortController().signal,
      prompt: SNAPSHOT_PROMPT,
      modelId: convFold.modelId ?? ctx.runtimeConfig.model?.modelId,
    });
    if (!content) {
      this.logger.warn(
        `fold returned empty, history not folded (conv ${ctx.conversationId}): used=${used} > limit=${Math.round(limit)}`,
      );
      return;
    }

    const [compactEvent] = await this.eventRepo.append(ctx.conversationId, [
      { type: 'compact', payload: { content } },
    ]);
    ctx.events.push(compactEvent);
    this.logger.info(
      `folded (conv ${ctx.conversationId}): ${used} tokens → 1 compact event`,
      {
        usedBefore: used,
        summaryTokens: estimateTokens([{ role: 'user', content }]),
      },
    );
  }
}
