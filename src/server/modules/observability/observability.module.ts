import { Global, Module } from '@nestjs/common';
import { ConversationModule } from '@/server/modules/conversation/conversation.module';
import { SettingsModule } from '@/server/modules/settings/settings.module';
import { ObservabilityController } from './observability.controller';
import { ObservabilityService } from './application/observability.service';
import { RunRecorder } from './application/run-recorder';
import { UsageRecorder } from './application/usage-recorder';
import { RequestTraceRecorder } from './application/request-trace-recorder';
import { RunRecordRepository } from './infrastructure/persistence/run-record.repository';
import { RunQueryRepository } from './infrastructure/persistence/run-query.repository';
import { LogFileReader } from './infrastructure/log-file.reader';
import { ProcessSampler } from './infrastructure/process-sampler';
import {
  LOG_READER,
  OBSERVABILITY_PORT,
  RUN_QUERY_PORT,
  RUN_RECORD_REPOSITORY,
} from './observability.di-tokens';

// 全局模块：agent / job / conversation 三个上下文都经 OBSERVABILITY_PORT 写记录，不必各自 import。
@Global()
@Module({
  imports: [ConversationModule, SettingsModule],
  controllers: [ObservabilityController],
  providers: [
    RunRecordRepository,
    RunQueryRepository,
    LogFileReader,
    ProcessSampler,
    { provide: RUN_RECORD_REPOSITORY, useExisting: RunRecordRepository },
    { provide: RUN_QUERY_PORT, useExisting: RunQueryRepository },
    { provide: LOG_READER, useExisting: LogFileReader },
    { provide: OBSERVABILITY_PORT, useExisting: RunRecorder },
    RunRecorder,
    UsageRecorder,
    RequestTraceRecorder,
    ObservabilityService,
  ],
  exports: [OBSERVABILITY_PORT],
})
export class ObservabilityModule {}
