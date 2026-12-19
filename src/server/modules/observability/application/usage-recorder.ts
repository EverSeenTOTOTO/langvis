import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import Logger from '@/server/utils/logger';
import { generateId } from '@/shared/utils';
import { signals } from '@/server/shared/signal';
import { TraceContext } from '@/server/utils/trace-context';
import { observabilityEnabled } from '@/server/shared/observability-flag';
import type {
  LlmCallRecord,
  RunModelCall,
  UsageSource,
} from '@/shared/types/observability';
import { RUN_RECORD_REPOSITORY } from '../observability.di-tokens';
import type { RunRecordRepositoryPort } from '../domain/port/run-record.repository.port';
import { RunRecorder } from './run-recorder';

/** 服务商回报优先、估算兜底的口径：有回报就是 provider，只有估算就是 estimate。 */
function usageSourceOf(record: LlmCallRecord): UsageSource {
  if (record.promptTokens !== null) return 'provider';
  if (record.estPromptTokens !== null) return 'estimate';
  return 'none';
}

/** 订阅 llm.call：按 TraceContext 把每次对服务商的调用归到运行 / 步 / 工具调用，写 run_model_calls。 */
@Injectable()
export class UsageRecorder implements OnModuleDestroy {
  private readonly logger = Logger.child({ source: 'UsageRecorder' });
  private readonly off: () => void;

  constructor(
    @Inject(RUN_RECORD_REPOSITORY)
    private readonly repo: RunRecordRepositoryPort,
    @Inject(RunRecorder) private readonly runs: RunRecorder,
  ) {
    this.off = signals.on('llm.call', record => this.onCall(record));
  }

  onModuleDestroy(): void {
    this.off();
  }

  private onCall(record: LlmCallRecord): void {
    const trace = TraceContext.get();
    // 开关关着：运行内的调用没有状态可挂（运行开始时已判），运行之外的调用在这里判。
    if (!observabilityEnabled(trace?.userId)) return;
    const runId = trace?.runId ?? null;
    const attribution = runId ? this.runs.attributionFor(runId) : null;
    // 工具内发起的非流式调用是元数据提取，不是压缩。
    const kind =
      record.kind === 'compaction' && attribution?.toolCallId
        ? 'metadata'
        : record.kind;
    const row: RunModelCall = {
      id: generateId('mc'),
      runId,
      stepSeq: attribution?.stepSeq ?? null,
      conversationId: trace?.conversationId ?? null,
      traceId: trace?.traceId ?? null,
      toolCallId: attribution?.toolCallId ?? null,
      kind,
      providerId: record.providerId,
      modelId: record.modelId,
      responseId: record.responseId,
      finishReason: record.finishReason,
      attempts: record.attempts,
      promptTokens: record.promptTokens,
      completionTokens: record.completionTokens,
      cachedTokens: record.cachedTokens,
      estPromptTokens: record.estPromptTokens,
      estCompletionTokens: record.estCompletionTokens,
      usageSource: usageSourceOf(record),
      ttftMs: record.ttftMs,
      durationMs: record.durationMs,
      status: record.status,
      errorCode: record.errorCode,
      units: record.units,
      createdAt: new Date(),
    };
    if (runId) {
      this.runs.applyModelCall(
        runId,
        {
          promptTokens: record.promptTokens,
          completionTokens: record.completionTokens,
          cachedTokens: record.cachedTokens,
          estPromptTokens: record.estPromptTokens,
          estCompletionTokens: record.estCompletionTokens,
          source: row.usageSource,
        },
        kind === 'chat' ? record.ttftMs : null,
        kind === 'compaction'
          ? { id: row.id, durationMs: record.durationMs }
          : undefined,
      );
      this.runs.recordModelCall(runId, row);
      return;
    }
    // 运行之外的调用（语音转写接口等）：直接写，归属只有会话与追踪标识。
    void this.repo
      .insertModelCalls([row])
      .catch(err =>
        this.logger.error('Model call record lost', { error: err }),
      );
  }
}
