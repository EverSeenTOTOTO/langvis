import { Inject } from '@nestjs/common';
import { CommandHandler, EventBus } from '@nestjs/cqrs';
import { ChatService } from '../service/chat.service';
import { SessionManager } from '../service/session-manager';
import { StartChatCommand, TurnInitiated } from '../../contracts';
import { TraceContext } from '@/server/utils/trace-context';
import Logger from '@/server/utils/logger';

@CommandHandler(StartChatCommand)
export class StartChatHandler {
  private readonly logger = Logger.child({ source: 'StartChatHandler' });

  constructor(
    @Inject(ChatService)
    private chatService: ChatService,
    @Inject(SessionManager)
    private sessionManager: SessionManager,
    @Inject(EventBus)
    private eventBus: EventBus,
  ) {}

  async execute(command: StartChatCommand): Promise<{ assistantId: string }> {
    const { conversationId, userMessage, userId } = command;
    if (TraceContext.get()) TraceContext.update({ conversationId });

    // 会话锁内完成「排队判定 → 持久化 → 登记」：与 rewind 截断、并发发起互斥
    // （check-then-act 竞态的内存侧同步——DB 事务看不见 activeRuns，互斥必须在进程内）。
    return this.sessionManager.withConversationLock(
      conversationId,
      async () => {
        // steering（排队语义）：活跃 run 期间不并发——user_input 事件已落日志，
        // 本轮 RunCompleted 后 CompleteTurnHandler 出队自动发起（drainQueuedTurn）。
        if (this.sessionManager.hasActiveRuns(conversationId)) {
          const queued = await this.chatService.startTurn({
            conversationId,
            userId,
            userMessage,
          });
          this.sessionManager.enqueueTurn(conversationId, queued.turnId);
          this.sessionManager.sendFrame(conversationId, {
            type: 'queued',
            content: userMessage.content,
            assistantMessageId: queued.turnId,
          });
          this.logger.info(`Turn queued (active run in flight)`, {
            chatId: conversationId,
            turnId: queued.turnId,
          });
          return { assistantId: queued.turnId };
        }

        // 持久化即登记：RunStarted 前的窗口里 rewind/并发发起都能看见本 turn
        const turn = await this.chatService.startTurn({
          conversationId,
          userId,
          userMessage,
        });
        this.sessionManager.markTurnStarting(conversationId, turn.turnId);

        try {
          // 屏障：等上一个 turn-end 维护（compact 等）完成后再动 ctx——
          // 否则 compact 落在本次 user_input 之后、被投影覆盖窗口丢掉。
          const maintStart = Date.now();
          await this.sessionManager.awaitMaintenance(conversationId);
          const maintWaitMs = Date.now() - maintStart;
          if (maintWaitMs > 0) {
            this.logger.info(`Turn waited for prior turn-end maintenance`, {
              maintWaitMs,
            });
          }

          const ctx = this.sessionManager.getCtx(conversationId);
          ctx.events.push(turn.turnEvent);

          this.eventBus.publish(
            new TurnInitiated(conversationId, {
              conversationId,
              turnId: turn.turnId,
              runtimeConfig: ctx.runtimeConfig,
              workDir: turn.workDir,
            }),
          );
        } catch (err) {
          this.sessionManager.unmarkTurnStarting(conversationId, turn.turnId);
          throw err;
        }

        return { assistantId: turn.turnId };
      },
    );
  }
}
