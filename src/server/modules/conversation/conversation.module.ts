import { Module } from '@nestjs/common';
import { CqrsModule } from '@nestjs/cqrs';
import type { Request, Response } from 'express';
import { ChatController } from './chat.controller';
import { SSE_TRANSPORT_FACTORY } from './conversation.di-tokens';
import { SSEServerTransport } from './infrastructure/transport';
import { ConversationController } from './conversation.controller';
import { ConversationGroupController } from './conversation-group.controller';
import { ConversationActivateHandler } from './application/command/conversation-activate.handler';
import { CreateConversationHandler } from './application/command/create-conversation.handler';
import { ConversationUpdateHandler } from './application/command/conversation-update.handler';
import { CancelChatHandler } from './application/command/cancel-chat.handler';
import { StartChatHandler } from './application/command/start-chat.handler';
import { TruncateChatHandler } from './application/command/truncate-chat.handler';
import { GetSessionStateHandler } from './application/query/get-session-state.handler';
import { GetMessagesHandler } from './application/query/get-messages.handler';
import { GetConversationsByWorkspaceHandler } from './application/query/get-conversations-by-workspace.handler';
import { GetRunViewHandler } from './application/query/get-run-view.handler';
import { RunStartedHandler } from './application/event/run-started.handler';
import { RunEventHandler } from './application/event/run-event.handler';
import { CompleteTurnHandler } from './application/event/complete-turn.handler';
import { ChatService } from './application/service/chat.service';
import {
  ReconstructStage,
  ConvFoldStage,
  UsageStage,
  CONTEXT_STAGES,
} from './application/stages';
import { SessionManager } from './application/service/session-manager';
import { RunMessageProjector } from './application/service/run-message-projector';
import { RunViewCache } from './application/service/run-view-cache';
import { OrphanRunReconciler } from './application/service/orphan-run-reconciler';
import { MessageRepository } from './infrastructure/persistence/message.repository';
import { ConversationRepository } from './infrastructure/persistence/conversation.repository';
import {
  MESSAGE_REPOSITORY,
  CONVERSATION_REPOSITORY,
} from './conversation.di-tokens';
import { AgentModule } from '@/server/modules/agent/agent.module';
import { StagePlan } from '@/server/shared/context';

@Module({
  imports: [CqrsModule, AgentModule],
  controllers: [
    ChatController,
    ConversationController,
    ConversationGroupController,
  ],
  providers: [
    {
      provide: SSE_TRANSPORT_FACTORY,
      useFactory: () => (req: Request, res: Response) =>
        new SSEServerTransport(req, res),
    },
    MessageRepository,
    { provide: MESSAGE_REPOSITORY, useExisting: MessageRepository },
    ConversationRepository,
    { provide: CONVERSATION_REPOSITORY, useExisting: ConversationRepository },
    ChatService,
    SessionManager,
    RunMessageProjector,
    RunViewCache,
    OrphanRunReconciler,
    ReconstructStage,
    ConvFoldStage,
    UsageStage,
    {
      provide: CONTEXT_STAGES,
      useFactory: (
        reconstruct: ReconstructStage,
        convFold: ConvFoldStage,
        usage: UsageStage,
      ) => new StagePlan([reconstruct, convFold, usage]),
      inject: [ReconstructStage, ConvFoldStage, UsageStage],
    },
    ConversationActivateHandler,
    CreateConversationHandler,
    ConversationUpdateHandler,
    CancelChatHandler,
    StartChatHandler,
    TruncateChatHandler,
    GetSessionStateHandler,
    GetMessagesHandler,
    GetConversationsByWorkspaceHandler,
    GetRunViewHandler,
    RunStartedHandler,
    RunEventHandler,
    CompleteTurnHandler,
  ],
})
export class ConversationModule {}
