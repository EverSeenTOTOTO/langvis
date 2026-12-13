import { DtoValidationPipe } from '@/server/pipes/dto-validation.pipe';
import {
  CreateConversationRequestDto,
  GetConversationsByWorkspaceRequestDto,
  UpdateConversationRequestDto,
  AddMessageToConversationRequestDto,
} from '@/shared/dto/controller';
import {
  Body,
  Controller,
  Delete,
  Get,
  HttpException,
  Inject,
  Param,
  Post,
  Put,
  Query,
  Req,
} from '@nestjs/common';
import type { Request } from 'express';
import { Role } from '@/shared/types/entities';
import {
  CONVERSATION_REPOSITORY,
  CONVERSATION_EVENT_REPOSITORY,
} from './conversation.di-tokens';
import type { ConversationRepositoryPort } from './domain/port/conversation.repository.port';
import type { ConversationEventRepositoryPort } from './domain/port/conversation-event.repository.port';
import { projectTurns } from '@/server/shared/context';
import { ConversationService } from './application/service/conversation.service';

const requireUserId = (req: Request): string => {
  const userId = req.user?.id;
  if (!userId) {
    throw new HttpException({ error: 'Unauthorized' }, 401);
  }
  return userId;
};

@Controller('conversation')
export class ConversationController {
  constructor(
    @Inject(CONVERSATION_REPOSITORY)
    private convRepo: ConversationRepositoryPort,
    @Inject(CONVERSATION_EVENT_REPOSITORY)
    private eventRepo: ConversationEventRepositoryPort,
    @Inject(ConversationService)
    private readonly conversationService: ConversationService,
  ) {}

  @Post()
  async createConversation(
    @Body(new DtoValidationPipe(CreateConversationRequestDto))
    dto: {
      name: string;
      config?: Record<string, unknown> | null;
      groupId?: string | null;
      groupName?: string;
      workspacePath?: string | null;
    },
    @Req() req: Request,
  ) {
    const userId = requireUserId(req);
    return this.conversationService.create({
      name: dto.name,
      userId,
      config: dto.config,
      groupId: dto.groupId,
      groupName: dto.groupName,
      workspacePath: dto.workspacePath,
    });
  }

  @Get('workspace')
  async listByWorkspace(
    @Query(new DtoValidationPipe(GetConversationsByWorkspaceRequestDto))
    dto: { workspacePath: string },
    @Req() req: Request,
  ) {
    const userId = requireUserId(req);
    const conversations = await this.conversationService.listByWorkspace(
      dto.workspacePath,
      userId,
    );
    return { conversations };
  }

  @Get(':id')
  async getConversationById(@Param('id') id: string, @Req() req: Request) {
    const userId = requireUserId(req);
    const conversation = await this.convRepo.findById(id, userId);
    if (!conversation) {
      throw new HttpException({ error: 'Conversation not found' }, 404);
    }
    return conversation;
  }

  @Put(':id')
  async updateConversation(
    @Param('id') id: string,
    @Body(new DtoValidationPipe(UpdateConversationRequestDto))
    dto: {
      name: string;
      config?: Record<string, unknown> | null;
      groupId?: string | null;
      groupName?: string;
    },
    @Req() req: Request,
  ) {
    const userId = requireUserId(req);
    // Existence/ownership (→ 404) validated in service.
    return this.conversationService.update({
      conversationId: id,
      userId,
      name: dto.name,
      config: dto.config,
      groupId: dto.groupId,
      groupName: dto.groupName,
    });
  }

  @Delete(':id')
  async deleteConversation(@Param('id') id: string, @Req() req: Request) {
    const userId = requireUserId(req);
    const result = await this.convRepo.delete(id, userId);
    if (!result) {
      throw new HttpException({ error: 'Conversation not found' }, 404);
    }
    return { success: true };
  }

  @Post(':id/messages')
  async addMessageToConversation(
    @Param('id') id: string,
    @Body(new DtoValidationPipe(AddMessageToConversationRequestDto))
    dto: { role: Role; content: string },
  ) {
    if (dto.role === Role.SYSTEM)
      throw new HttpException({ error: 'system role not allowed' }, 400);
    const rows = await this.eventRepo.append(id, [
      {
        type: dto.role === Role.USER ? 'user_input' : 'assistant_output',
        payload: { content: dto.content },
      },
    ]);
    return rows;
  }

  // rewind：截断该 user 消息起的会话（纯对话回退，不动文件——文件交给 git）。
  // 与 turn 建立在同一把会话锁上串行化;有作业在跑 → 409（ExceptionBase 状态码经全局 filter 映射）。
  @Post(':id/rewind/:messageId')
  async rewind(
    @Param('id') id: string,
    @Param('messageId') messageId: string,
    @Req() req: Request,
  ) {
    const userId = requireUserId(req);
    const { deleted } = await this.conversationService.rewind({
      conversationId: id,
      userId,
      turnId: messageId,
    });
    return { id, messageId, restored: true, deletedMessages: deleted };
  }

  @Get(':id/messages')
  async getMessagesByConversationId(@Param('id') id: string) {
    return this.conversationService.getMessages(id);
  }

  /** rewind 点列表：全部 user 消息（turn 锚点），新到旧。 */
  @Get(':id/turns')
  async listTurns(@Param('id') id: string, @Req() req: Request) {
    const userId = requireUserId(req);
    const conversation = await this.convRepo.findById(id, userId);
    if (!conversation) {
      throw new HttpException({ error: 'Conversation not found' }, 404);
    }

    const events = await this.eventRepo.findByConversationId(id);
    const turns = projectTurns(events).map(t => ({
      ...t,
      createdAt: new Date(t.createdAt).toISOString(),
    }));
    return { turns };
  }
}
