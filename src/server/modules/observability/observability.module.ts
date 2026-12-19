import { Global, Module } from '@nestjs/common';
import { ConversationModule } from '@/server/modules/conversation/conversation.module';
import { SettingsModule } from '@/server/modules/settings/settings.module';
import { RunRecorder } from './application/run-recorder';
import { UsageRecorder } from './application/usage-recorder';
import { RequestTraceRecorder } from './application/request-trace-recorder';
import { RunRecordRepository } from './infrastructure/persistence/run-record.repository';
import {
  OBSERVABILITY_PORT,
  RUN_RECORD_REPOSITORY,
} from './observability.di-tokens';

// 全局模块：agent / job / conversation 三个上下文都经 OBSERVABILITY_PORT 写记录，不必各自 import。
@Global()
@Module({
  imports: [ConversationModule, SettingsModule],
  providers: [
    RunRecordRepository,
    { provide: RUN_RECORD_REPOSITORY, useExisting: RunRecordRepository },
    { provide: OBSERVABILITY_PORT, useExisting: RunRecorder },
    RunRecorder,
    UsageRecorder,
    RequestTraceRecorder,
  ],
  exports: [OBSERVABILITY_PORT],
})
export class ObservabilityModule {}
