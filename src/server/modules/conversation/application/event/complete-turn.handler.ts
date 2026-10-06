import { Inject } from '@nestjs/common';
import { EventBus, EventsHandler } from '@nestjs/cqrs';
import { RunCompleted } from '@/server/modules/agent/contracts';
import { SessionManager } from '../service/session-manager';
import { ChatService } from '../service/chat.service';
import { RunMessageProjector } from '../service/run-message-projector';
import { convStages } from '@/server/shared/context';
import { TurnInitiated } from '../../contracts';
import { projectToLlmMessages } from '../service/history-projection';
import type { ModelRegistryPort } from '@/server/infrastructure/model-registry.port';
import { MODEL_REGISTRY_PORT } from '@/server/infrastructure/model-registry.port';
import Logger from '@/server/utils/logger';

// RunCompleted 订阅者，线性编排 turn-end。finalizeRun + drainQueuedTurn 恒执行——
// 任何一步抛错（含 ctx 缺失）也不许把 activeRuns/队列卡死。
@EventsHandler(RunCompleted)
export class CompleteTurnHandler {
  private readonly logger = Logger.child({ source: 'CompleteTurnHandler' });

  constructor(
    @Inject(SessionManager)
    private sessionManager: SessionManager,
    @Inject(ChatService)
    private chatService: ChatService,
    @Inject(RunMessageProjector)
    private readonly projector: RunMessageProjector,
    @Inject(EventBus)
    private eventBus: EventBus,
    @Inject(MODEL_REGISTRY_PORT)
    private readonly modelRegistry: ModelRegistryPort,
  ) {}

  async handle(event: RunCompleted): Promise<void> {
    const { conversationId, messageId, agentRunId } = event.payload;
    try {
      await this.sessionManager.awaitMaintenance(conversationId);
      // 轮次行落库屏障：turn-end 策略（fold/reconstruct/usage）读到完整日志后再跑。
      await this.projector.drain(conversationId);

      const events = this.sessionManager.getRunEvents(
        conversationId,
        messageId,
      );
      if (!events || events.length === 0) return;

      const ctx = this.sessionManager.getCtx(conversationId);

      this.sessionManager.beginMaintenance(conversationId);
      try {
        const content =
          this.sessionManager.getFinalContent(conversationId, messageId) ?? '';
        const assistant = await this.chatService.persistAssistantContent(
          messageId,
          content,
        );
        // 占位行已由 RunStarted 镜像进 ctx；此处原位刷新填充后的终稿。
        if (assistant) {
          this.sessionManager.upsertContextRow(conversationId, assistant);
        }

        this.sessionManager.flushRunView(conversationId, messageId);
        // turn-end transform（reconstruct 截头标记 → compact 折叠历史 → usage 量压缩后用量）。
        for await (const frame of convStages(ctx, 'turn-end', {
          messageId,
          runId: agentRunId,
        })) {
          if (frame) this.sessionManager.sendFrame(conversationId, frame);
        }
      } catch (err) {
        this.logger.warn(
          `turn-end maintenance failed: ${(err as Error)?.message ?? err}`,
        );
      } finally {
        this.sessionManager.endMaintenance(conversationId);
      }
    } catch (err) {
      // awaitMaintenance/getRunEvents/getCtx 层的意外——不吞，但要先保证收尾
      this.logger.error(
        `turn completion aborted before maintenance: ${(err as Error)?.message ?? err}`,
      );
    } finally {
      // early-return（无事件）路径也等投影队列排干，防轮次行漏进下一 turn 读窗。
      await this.projector.drain(conversationId).catch(() => {});
      this.sessionManager.finalizeRun(conversationId, messageId);
      await this.drainQueuedTurn(conversationId).catch(err => {
        this.logger.error(`drain queued turn failed: ${err}`);
      });
    }
  }

  // steering 出队:FIFO 发起下一个排队 turn(已持久化,补 ctx 投影与 TurnInitiated)。会话锁内执行。
  private async drainQueuedTurn(conversationId: string): Promise<void> {
    await this.sessionManager.withConversationLock(conversationId, async () => {
      // 先取 ctx 再出队——ctx 缺失时队列原位保留（可被后续 RunCompleted 重试），不丢 turn
      const ctx = this.sessionManager.getCtx(conversationId);
      const assistantId = this.sessionManager.dequeueTurn(conversationId);
      if (!assistantId) return;

      const { turns, workDir } = await this.chatService.listPendingTurns(
        conversationId,
        [assistantId],
      );
      if (turns.length === 0) {
        this.logger.warn(`queued turn missing persisted pair`, {
          chatId: conversationId,
          assistantId,
        });
        return;
      }
      for (const turn of turns) ctx.messages.push(turn.userMessage);

      for await (const frame of convStages(ctx, 'turn-start')) {
        if (frame) this.sessionManager.sendFrame(conversationId, frame);
      }

      const assistantMessage = turns[0]!.assistantMessage;
      this.sessionManager.markTurnStarting(conversationId, assistantMessage.id);
      try {
        this.eventBus.publish(
          new TurnInitiated(conversationId, {
            conversationId,
            assistantMessage,
            runtimeConfig: ctx.runtimeConfig,
            effectiveHistory: projectToLlmMessages(
              ctx.messages,
              this.modelRegistry.resolveContextSize(ctx.runtimeConfig),
            ),
            workDir,
          }),
        );
      } catch (err) {
        this.sessionManager.unmarkTurnStarting(
          conversationId,
          assistantMessage.id,
        );
        throw err;
      }
      this.logger.info(`Drained queued turn`, {
        chatId: conversationId,
        assistantId,
      });
    });
  }
}
