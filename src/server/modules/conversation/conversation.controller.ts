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
import { CommandBus, QueryBus } from '@nestjs/cqrs';
import {
  CONVERSATION_REPOSITORY,
  CONVERSATION_EVENT_REPOSITORY,
} from './conversation.di-tokens';
import type { ConversationRepositoryPort } from './domain/port/conversation.repository.port';
import type { ConversationEventRepositoryPort } from './domain/port/conversation-event.repository.port';
import { projectTurns } from '@/server/shared/context';
import {
  ConversationUpdateCommand,
  CreateConversationCommand,
  GetConversationsByWorkspaceQuery,
  GetMessagesQuery,
} from './contracts';
import { SessionManager } from './application/service/session-manager';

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
    @Inject(CommandBus) private commandBus: CommandBus,
    @Inject(QueryBus) private queryBus: QueryBus,
    @Inject(SessionManager) private sessionManager: SessionManager,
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
    return this.commandBus.execute(
      new CreateConversationCommand(
        dto.name,
        userId,
        dto.config,
        dto.groupId,
        dto.groupName,
        dto.workspacePath,
      ),
    );
  }

  @Get('workspace')
  async listByWorkspace(
    @Query(new DtoValidationPipe(GetConversationsByWorkspaceRequestDto))
    dto: { workspacePath: string },
    @Req() req: Request,
  ) {
    const userId = requireUserId(req);
    const conversations = await this.queryBus.execute(
      new GetConversationsByWorkspaceQuery(dto.workspacePath, userId),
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
    // Existence/ownership (→ 404) + agent immutability (→ 409) validated in handler.
    return this.commandBus.execute(
      new ConversationUpdateCommand(
        id,
        userId,
        dto.name,
        dto.config,
        dto.groupId,
        dto.groupName,
      ),
    );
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

  // steps/status 读模型组装在 GetMessagesHandler；controller 只做 HTTP 适配。
  // rewind：截断该 user 消息起的会话（纯对话回退，不动文件——文件交给 git）。 会话锁内执行——与 turn 发起/出队互斥，防截断窗口内新 turn 落库被误删。
  @Post(':id/rewind/:messageId')
  async rewind(
    @Req() req: Request,
    @Param('id') id: string,
    @Param('messageId') messageId: string,
  ) {
    const userId = requireUserId(req);
    const conversation = await this.convRepo.findById(id, userId);
    if (!conversation) {
      throw new HttpException({ error: 'Conversation not found' }, 404);
    }

    return this.sessionManager.withConversationLock(id, async () => {
      if (this.sessionManager.hasActiveRuns(id)) {
        throw new HttpException(
          { error: 'Run in flight — wait or cancel before rewinding' },
          409,
        );
      }

      const events = await this.eventRepo.findByConversationId(id);
      const anchor = events.find(
        e => e.id === messageId && e.type === 'user_input',
      );
      if (!anchor) {
        throw new HttpException({ error: 'No such turn' }, 404);
      }
      const deleted = await this.eventRepo.deleteFromSeq(id, anchor.seq);

      // 逐出内存会话——下一 turn 从 DB 重建上下文；后台 bash 任务一并清理
      this.sessionManager.disposeChat(id);

      return { id, messageId, restored: true, deletedMessages: deleted };
    });
  }

  @Get(':id/messages')
  async getMessagesByConversationId(@Param('id') id: string) {
    return this.queryBus.execute(new GetMessagesQuery(id));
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
