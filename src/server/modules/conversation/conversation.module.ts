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
import { RunStartedHandler } from './application/event/run-started.handler';
import { RunEventHandler } from './application/event/run-event.handler';
import {
  RunLifecycleStartedHandler,
  RunLifecycleEndedHandler,
} from './application/event/run-lifecycle.handler';
import { CompleteTurnHandler } from './application/event/complete-turn.handler';
import { ChatService } from './application/service/chat.service';
import {
  ConvFoldStage,
  UsageStage,
  CONTEXT_STAGES,
} from './application/stages';
import { SessionManager } from './application/service/session-manager';
import { RunMessageProjector } from './application/service/run-message-projector';
import { OrphanRunReconciler } from './application/service/orphan-run-reconciler';
import { ConversationRepository } from './infrastructure/persistence/conversation.repository';
import { ConversationEventRepository } from './infrastructure/persistence/conversation-event.repository';
import {
  CONVERSATION_REPOSITORY,
  CONVERSATION_EVENT_REPOSITORY,
} from './conversation.di-tokens';
import { StagePlan } from '@/server/shared/context';

@Module({
  imports: [CqrsModule],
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
    ConversationRepository,
    { provide: CONVERSATION_REPOSITORY, useExisting: ConversationRepository },
    ConversationEventRepository,
    {
      provide: CONVERSATION_EVENT_REPOSITORY,
      useExisting: ConversationEventRepository,
    },
    ChatService,
    SessionManager,
    RunMessageProjector,
    OrphanRunReconciler,
    ConvFoldStage,
    UsageStage,
    {
      provide: CONTEXT_STAGES,
      useFactory: (convFold: ConvFoldStage, usage: UsageStage) =>
        new StagePlan([convFold, usage]),
      inject: [ConvFoldStage, UsageStage],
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
    RunStartedHandler,
    RunEventHandler,
    RunLifecycleStartedHandler,
    RunLifecycleEndedHandler,
    CompleteTurnHandler,
  ],
  exports: [CONVERSATION_EVENT_REPOSITORY],
})
export class ConversationModule {}
