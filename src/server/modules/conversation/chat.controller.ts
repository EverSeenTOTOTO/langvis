import {
  Controller,
  HttpException,
  Inject,
  Param,
  Post,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { ConversationService } from './application/service/conversation.service';
import {
  ConversationNotFoundError,
  MessageNotFoundError,
} from './domain/errors';

const requireUserId = (req: Request): string => {
  const userId = req.user?.id;
  if (!userId) {
    throw new HttpException({ error: 'Unauthorized' }, 401);
  }
  return userId;
};

// 发消息/取消/重试/SSE 续传归作业脊柱(job 模块的 JobController);这里只剩会话截断。
@Controller('chat')
export class ChatController {
  constructor(
    @Inject(ConversationService)
    private readonly conversationService: ConversationService,
  ) {}

  /** 截断会话到某 turn 之前(含该 turn);有作业在跑 → 409。 */
  @Post('truncate/:conversationId/:turnId')
  async truncate(
    @Param('conversationId') conversationId: string,
    @Param('turnId') turnId: string,
    @Req() req: Request,
  ) {
    const userId = requireUserId(req);
    try {
      await this.conversationService.rewind({
        conversationId,
        userId,
        turnId,
      });
    } catch (err) {
      if (err instanceof ConversationNotFoundError) {
        throw new HttpException({ error: 'Conversation not found' }, 404);
      }
      if (err instanceof MessageNotFoundError) {
        throw new HttpException({ error: 'No such turn' }, 404);
      }
      throw err;
    }
    req.log.info(`Truncated conversation ${conversationId} before ${turnId}`);
    return { success: true };
  }
}
