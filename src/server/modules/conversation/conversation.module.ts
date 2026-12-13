import { Module } from '@nestjs/common';
import { ChatController } from './chat.controller';
import { ConversationController } from './conversation.controller';
import { ConversationGroupController } from './conversation-group.controller';
import { ChatService } from './application/service/chat.service';
import { ConversationService } from './application/service/conversation.service';
import {
  ConvFoldStage,
  UsageStage,
  CONTEXT_STAGES,
} from './application/stages';
import { ConversationRepository } from './infrastructure/persistence/conversation.repository';
import { ConversationEventRepository } from './infrastructure/persistence/conversation-event.repository';
import { JobRepository } from './infrastructure/persistence/job.repository';
import {
  CONVERSATION_REPOSITORY,
  CONVERSATION_EVENT_REPOSITORY,
  JOB_REPOSITORY,
} from './conversation.di-tokens';
import { CONVERSATION_SERVICE } from './contracts';
import { StagePlan } from '@/server/shared/context';

// 会话 BC:只管事实(事件日志 + 作业记录),不依赖 agent/job。
// 对外只导出端口 token——作业脊柱经 CONVERSATION_SERVICE 驱动 turn,经事件仓储读种子。
@Module({
  controllers: [
    ChatController,
    ConversationController,
    ConversationGroupController,
  ],
  providers: [
    ConversationRepository,
    { provide: CONVERSATION_REPOSITORY, useExisting: ConversationRepository },
    ConversationEventRepository,
    {
      provide: CONVERSATION_EVENT_REPOSITORY,
      useExisting: ConversationEventRepository,
    },
    JobRepository,
    { provide: JOB_REPOSITORY, useExisting: JobRepository },
    ChatService,
    ConversationService,
    { provide: CONVERSATION_SERVICE, useExisting: ConversationService },
    ConvFoldStage,
    UsageStage,
    {
      provide: CONTEXT_STAGES,
      useFactory: (convFold: ConvFoldStage, usage: UsageStage) =>
        new StagePlan([convFold, usage]),
      inject: [ConvFoldStage, UsageStage],
    },
  ],
  exports: [
    CONVERSATION_REPOSITORY,
    CONVERSATION_EVENT_REPOSITORY,
    JOB_REPOSITORY,
    CONVERSATION_SERVICE,
  ],
})
export class ConversationModule {}
