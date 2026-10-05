import {
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import type { SseTransportFactory } from './conversation.di-tokens';
import { SSE_TRANSPORT_FACTORY } from './conversation.di-tokens';
import type { AuthPort } from '@/server/modules/user/user.di-tokens';
import { AUTH_PORT } from '@/server/modules/user/user.di-tokens';
import { CommandBus, QueryBus } from '@nestjs/cqrs';
import {
  CancelChatRequestDto,
  CancelMessageRequestDto,
  StartChatRequestDto,
} from '@/shared/dto/controller';
import { DtoValidationPipe } from '@/server/pipes/dto-validation.pipe';
import {
  CancelChatCommand,
  ConversationActivateCommand,
  GetSessionStateQuery,
  StartChatCommand,
  TruncateConversationCommand,
} from './contracts';

@Controller('chat')
export class ChatController {
  constructor(
    @Inject(CommandBus) private commandBus: CommandBus,
    @Inject(QueryBus) private queryBus: QueryBus,
    @Inject(AUTH_PORT) private authService: AuthPort,
    @Inject(SSE_TRANSPORT_FACTORY)
    private readonly sseTransportFactory: SseTransportFactory,
  ) {}

  // SSE 端点：transport 经工厂 token 构造（实现归 infrastructure），经 command 入 session；
  // 自持 res，返回值语义不适用。
  @Get('activate/:conversationId')
  async activate(
    @Param('conversationId') conversationId: string,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const userId = await this.authService.getUserId(req.headers.cookie ?? '');
    await this.commandBus.execute(
      new ConversationActivateCommand(
        conversationId,
        userId,
        this.sseTransportFactory(req, res),
      ),
    );
    req.log.info('SSE session established', {
      sessionId: conversationId,
      userId,
    });
  }

  @Post('cancel/:conversationId')
  async cancelChat(
    @Param('conversationId') conversationId: string,
    @Body(new DtoValidationPipe(CancelChatRequestDto))
    dto: CancelChatRequestDto,
    @Req() req: Request,
  ) {
    // Session existence validated in handler (→ 404).
    await this.commandBus.execute(
      new CancelChatCommand(
        conversationId,
        undefined,
        dto.reason ?? 'Cancelled by user',
      ),
    );
    req.log.info(`Cancelled streaming for conversation ${conversationId}`);
    return { success: true };
  }

  @Post('cancel/:conversationId/:messageId')
  async cancelMessage(
    @Param('conversationId') conversationId: string,
    @Param('messageId') messageId: string,
    @Body(new DtoValidationPipe(CancelMessageRequestDto))
    dto: { reason?: string },
  ) {
    // Active-run existence validated in handler (→ 404).
    await this.commandBus.execute(
      new CancelChatCommand(
        conversationId,
        messageId,
        dto.reason ?? 'Cancelled by user',
      ),
    );
    return { success: true };
  }

  @Post('start/:conversationId')
  async chat(
    @Param('conversationId') conversationId: string,
    @Body(new DtoValidationPipe(StartChatRequestDto)) dto: StartChatRequestDto,
    @Req() req: Request,
  ) {
    const userId = await this.authService.getUserId(req.headers.cookie ?? '');
    const { assistantId } = await this.commandBus.execute(
      new StartChatCommand(
        conversationId,
        {
          role: dto.role,
          content: dto.content,
          attachments: dto.attachments,
        },
        userId,
      ),
    );
    return { success: true, messageId: assistantId };
  }

  @Post('truncate/:conversationId/:messageId')
  async truncate(
    @Param('conversationId') conversationId: string,
    @Param('messageId') messageId: string,
    @Req() req: Request,
  ) {
    const userId = await this.authService.getUserId(req.headers.cookie ?? '');
    await this.commandBus.execute(
      new TruncateConversationCommand(conversationId, messageId, userId),
    );
    req.log.info(
      `Truncated conversation ${conversationId} before ${messageId}`,
    );
    return { success: true };
  }

  // 客户端只关心 null/非 null（会话是否存活）
  @Get('session/:conversationId')
  async getSessionState(@Param('conversationId') conversationId: string) {
    const state = await this.queryBus.execute(
      new GetSessionStateQuery(conversationId),
    );
    return state ? { active: true } : null;
  }
}
