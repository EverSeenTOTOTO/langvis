import { Inject } from '@nestjs/common';
import { CommandHandler } from '@nestjs/cqrs';
import { ChatService } from '../service/chat.service';
import { SessionManager } from '../service/session-manager';
import { TruncateConversationCommand } from '../../contracts';
import { MessageNotFoundError } from '../../domain/errors';

// 截断到某 turn 之前:删该 user_input 事件及之后(含 compact/轮次),重置 ctx 事件镜像。重发走常规发送路径。
@CommandHandler(TruncateConversationCommand)
export class TruncateChatHandler {
  constructor(
    @Inject(ChatService)
    private chatService: ChatService,
    @Inject(SessionManager)
    private sessionManager: SessionManager,
  ) {}

  async execute(command: TruncateConversationCommand): Promise<void> {
    const { conversationId, turnId, userId } = command;

    await this.chatService.requireConversation(conversationId, userId);

    const events = await this.chatService.getConversationEvents(conversationId);
    const anchor = events.find(e => e.id === turnId);
    if (!anchor || anchor.type !== 'user_input')
      throw new MessageNotFoundError(turnId);

    // 在飞 run 先清零(取消事件回流后再删,防投影器往已截断的日志尾追加)。
    await this.sessionManager.cancelAllActiveRuns(
      conversationId,
      'Retry truncation',
    );
    // 屏障：等上一 turn-end 维护（compact 等）落定，别让折叠写回被截断后的残留时序覆盖。
    await this.sessionManager.awaitMaintenance(conversationId);

    await this.chatService.deleteEventsFromSeq(conversationId, anchor.seq);

    // ctx 事件镜像是读路径基础,截断后须重置为删除后的剩余。
    if (this.sessionManager.hasCtx(conversationId)) {
      const remaining =
        await this.chatService.getConversationEvents(conversationId);
      this.sessionManager.activateContext(
        conversationId,
        remaining,
        this.sessionManager.getCtx(conversationId).runtimeConfig,
      );
    }
  }
}
