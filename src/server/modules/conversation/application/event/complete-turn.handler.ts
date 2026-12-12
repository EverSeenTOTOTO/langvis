import { Inject } from '@nestjs/common';
import { EventBus, EventsHandler } from '@nestjs/cqrs';
import { RunCompleted } from '@/server/modules/agent/contracts';
import { SessionManager } from '../service/session-manager';
import { ChatService } from '../service/chat.service';
import { RunMessageProjector } from '../service/run-message-projector';
import { convStages } from '@/server/shared/context';
import { TurnInitiated } from '../../contracts';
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
  ) {}

  async handle(event: RunCompleted): Promise<void> {
    const { conversationId, turnId } = event.payload;
    try {
      await this.sessionManager.awaitMaintenance(conversationId);
      // 轮次行落库屏障:turn-end 策略(conv-fold/usage)读到完整日志后再跑。
      await this.projector.drain(conversationId);

      const ctx = this.sessionManager.getCtx(conversationId);

      this.sessionManager.beginMaintenance(conversationId);
      try {
        this.sessionManager.flushRunView(conversationId, turnId);
        // turn-end transform(conv-fold 折叠历史 → usage 压缩后用量)。
        for await (const frame of convStages(ctx, 'turn-end')) {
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
      // awaitMaintenance/getCtx 层的意外——不吞，但要先保证收尾
      this.logger.error(
        `turn completion aborted before maintenance: ${(err as Error)?.message ?? err}`,
      );
    } finally {
      // early-return 路径也等投影队列排干,防轮次行漏进下一 turn 读窗。
      await this.projector.drain(conversationId).catch(() => {});
      this.sessionManager.finalizeRun(conversationId, turnId);
      await this.drainQueuedTurn(conversationId).catch(err => {
        this.logger.error(`drain queued turn failed: ${err}`);
      });
    }
  }

  // steering 出队:FIFO 发起下一个排队 turn(user_input 已落日志,补 ctx 镜像与 TurnInitiated)。会话锁内执行。
  private async drainQueuedTurn(conversationId: string): Promise<void> {
    await this.sessionManager.withConversationLock(conversationId, async () => {
      // 先取 ctx 再出队——ctx 缺失时队列原位保留（可被后续 RunCompleted 重试），不丢 turn
      const ctx = this.sessionManager.getCtx(conversationId);
      const turnId = this.sessionManager.dequeueTurn(conversationId);
      if (!turnId) return;

      const events =
        await this.chatService.getConversationEvents(conversationId);
      const turnEvent = events.find(e => e.id === turnId);
      if (!turnEvent || turnEvent.type !== 'user_input') {
        this.logger.warn(`queued turn event missing`, {
          chatId: conversationId,
          turnId,
        });
        return;
      }
      ctx.events.push(turnEvent);

      const workDir = await this.chatService
        .resolveConversationWorkspace(conversationId)
        .catch(() => null);

      for await (const frame of convStages(ctx, 'turn-start')) {
        if (frame) this.sessionManager.sendFrame(conversationId, frame);
      }

      this.sessionManager.markTurnStarting(conversationId, turnId);
      try {
        this.eventBus.publish(
          new TurnInitiated(conversationId, {
            conversationId,
            turnId,
            runtimeConfig: ctx.runtimeConfig,
            workDir: workDir ?? '/tmp',
          }),
        );
      } catch (err) {
        this.sessionManager.unmarkTurnStarting(conversationId, turnId);
        throw err;
      }
      this.logger.info(`Drained queued turn`, {
        chatId: conversationId,
        turnId,
      });
    });
  }
}
