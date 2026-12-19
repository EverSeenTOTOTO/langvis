import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import Logger from '@/server/utils/logger';
import { signals } from '@/server/shared/signal';
import { observabilityEnabled } from '@/server/shared/observability-flag';
import type { HttpRequestTrace } from '@/shared/types/observability';
import { RUN_RECORD_REPOSITORY } from '../observability.di-tokens';
import type { RunRecordRepositoryPort } from '../domain/port/run-record.repository.port';

/** 订阅 http.response：有轮次或作业归属的请求落 request_traces——请求 → 作业 → 运行的链路从这里起头。 */
@Injectable()
export class RequestTraceRecorder implements OnModuleDestroy {
  private readonly logger = Logger.child({ source: 'RequestTraceRecorder' });
  private readonly off: () => void;

  constructor(
    @Inject(RUN_RECORD_REPOSITORY)
    private readonly repo: RunRecordRepositoryPort,
  ) {
    this.off = signals.on('http.response', trace => this.onResponse(trace));
  }

  onModuleDestroy(): void {
    this.off();
  }

  private onResponse(trace: HttpRequestTrace): void {
    if (!trace.traceId || (!trace.turnId && !trace.jobId)) return;
    if (!observabilityEnabled(trace.userId)) return;
    void this.repo
      .upsertRequestTrace({ ...trace, rootJobId: trace.jobId })
      .catch(err =>
        this.logger.error('Request trace record lost', { error: err }),
      );
  }
}
