import { Inject } from '@nestjs/common';
import { formatToday, generateId } from '@/shared/utils';
import { EventsHandler, EventBus } from '@nestjs/cqrs';
import { TurnInitiated } from '@/server/modules/conversation/contracts';
import { CONVERSATION_EVENT_REPOSITORY } from '@/server/modules/conversation/conversation.di-tokens';
import type { ConversationEventRepositoryPort } from '@/server/modules/conversation/contracts';
import { assembleSeed } from '@/server/shared/context';
import type { ModelRegistryPort } from '@/server/infrastructure/model-registry.port';
import { MODEL_REGISTRY_PORT } from '@/server/infrastructure/model-registry.port';
import type { RunEventPayload } from '@/server/modules/agent/contracts';
import {
  RunStarted,
  RunEvent,
  RunCompleted,
} from '@/server/modules/agent/contracts';
import { AgentRunExecutor } from '../service/agent-run-executor';
import { AgentService } from '../service/agent.service';
import Logger from '@/server/utils/logger';

// AgentRunHandler —— TurnInitiated 的订阅者，只驱动 agent 执行，不感知会话内部。
// 种子 = 事件日志经 assembleSeed 读时装配（system prompt 读时派生，不持久化）。
@EventsHandler(TurnInitiated)
export class AgentRunHandler {
  private readonly logger = Logger.child({ source: 'AgentRunHandler' });

  constructor(
    @Inject(AgentRunExecutor) private executor: AgentRunExecutor,
    @Inject(AgentService) private agentService: AgentService,
    @Inject(EventBus) private eventBus: EventBus,
    @Inject(CONVERSATION_EVENT_REPOSITORY)
    private readonly eventRepo: ConversationEventRepositoryPort,
    @Inject(MODEL_REGISTRY_PORT)
    private readonly modelRegistry: ModelRegistryPort,
  ) {}

  async handle(event: TurnInitiated): Promise<void> {
    const { conversationId, turnId, runtimeConfig, workDir } = event.payload;
    const runId = generateId('run');
    const startTime = Date.now();
    // 全程 try/finally：RunStarted 前的失败（如 buildToolSet）也必须发 RunCompleted，
    // 否则 conv 侧 startingTurns/activeRuns 永不清理（幻影活跃 run，后续消息全部死排队）。
    try {
      const events = await this.eventRepo.findByConversationId(conversationId);
      const { messages: seed, base } = assembleSeed(events, {
        systemPrompt: await this.agentService.getSystemPrompt(),
        today: formatToday(),
        contextSize: this.modelRegistry.resolveContextSize(runtimeConfig),
      });
      const toolSet = this.agentService.buildToolSet();

      this.eventBus.publish(
        new RunStarted(conversationId, {
          conversationId,
          turnId,
          runId,
        }),
      );

      for await (const enriched of this.executor.launch({
        runId,
        workDir,
        conversationId,
        runtimeConfig,
        seed,
        seedBase: base,
        toolSet,
        interactive: true,
      })) {
        this.eventBus.publish(
          new RunEvent(runId, {
            conversationId,
            turnId,
            event: enriched,
          } satisfies RunEventPayload),
        );
      }
    } finally {
      this.eventBus.publish(
        new RunCompleted(conversationId, {
          conversationId,
          turnId,
          agentRunId: runId,
        }),
      );
      this.logger.info(
        `Agent run finished: totalTime=${Date.now() - startTime}ms session=${conversationId}`,
      );
    }
  }
}
