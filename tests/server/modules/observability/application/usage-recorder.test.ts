import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Logger from '@/server/utils/logger';
import { RunRecorder } from '@/server/modules/observability/application/run-recorder';
import { UsageRecorder } from '@/server/modules/observability/application/usage-recorder';
import type { RunRecordRepositoryPort } from '@/server/modules/observability/domain/port/run-record.repository.port';
import { signals } from '@/server/shared/signal';
import { TraceContext } from '@/server/utils/trace-context';
import { loadObservabilityFlag } from '@/server/shared/observability-flag';
import type { EnrichedEvent } from '@/shared/types/events';
import type {
  LlmCallRecord,
  RunModelCall,
  RunRecord,
} from '@/shared/types/observability';

// 每次服务商调用的归属与落行：运行内归到步 / 工具调用并累计运行用量，运行外直接写；开关关着不写。
const errorLog = vi.spyOn(Logger, 'error').mockImplementation(() => undefined);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

class FakeRepo implements RunRecordRepositoryPort {
  modelCalls: RunModelCall[] = [];
  updates: Array<Partial<RunRecord>> = [];
  fail = false;
  async insertRun(): Promise<void> {}
  async updateRunIfRunning(_id: string, patch: Partial<RunRecord>) {
    this.updates.push(patch);
    return true;
  }
  async markIncomplete(): Promise<void> {}
  async insertSteps(): Promise<void> {}
  async insertModelCalls(rows: RunModelCall[]): Promise<void> {
    if (this.fail) throw new Error('connection terminated');
    this.modelCalls.push(...rows);
  }
  async insertToolCalls(): Promise<void> {}
  async insertCompactions(): Promise<void> {}
  async upsertRequestTrace(): Promise<void> {}
  async deleteByRootJob(): Promise<number> {
    return 0;
  }
  async countRunningOrphans(): Promise<number> {
    return 0;
  }
  async latestJobRunUsage() {
    return null;
  }
}

const call = (patch: Partial<LlmCallRecord> = {}): LlmCallRecord => ({
  kind: 'embedding',
  providerId: 'fake',
  modelId: 'fake:emb',
  responseId: null,
  finishReason: null,
  attempts: 1,
  promptTokens: null,
  completionTokens: null,
  cachedTokens: null,
  estPromptTokens: null,
  estCompletionTokens: null,
  ttftMs: null,
  durationMs: 12,
  status: 'ok',
  errorCode: null,
  units: { texts: 3, batches: 1 },
  ...patch,
});

let repo: FakeRepo;
let recorder: RunRecorder;
let usage: UsageRecorder;
let enabled = true;

beforeEach(() => {
  errorLog.mockClear();
  enabled = true;
  repo = new FakeRepo();
  recorder = new RunRecorder(
    repo,
    { findById: async () => null } as never,
    { findByUserId: async () => ({ observabilityEnabled: enabled }) } as never,
  );
  usage = new UsageRecorder(repo, recorder);
});
afterEach(() => {
  usage.onModuleDestroy();
  recorder.onModuleDestroy();
});

describe('UsageRecorder', () => {
  it('运行外的调用（向量化 / 语音）：直接写一行，带 units 与追踪标识，不挂运行', async () => {
    TraceContext.run({ traceId: 'req_e', conversationId: 'conv_1' }, () => {
      signals.emit('llm.call', call());
    });
    await sleep(10);
    expect(repo.modelCalls).toHaveLength(1);
    expect(repo.modelCalls[0]).toMatchObject({
      id: expect.stringMatching(/^mc_/),
      runId: null,
      stepSeq: null,
      toolCallId: null,
      conversationId: 'conv_1',
      traceId: 'req_e',
      kind: 'embedding',
      units: { texts: 3, batches: 1 },
      usageSource: 'none',
      status: 'ok',
    });
  });

  it('开关关着：运行外的调用不写', async () => {
    enabled = false;
    expect(await loadObservabilityFlag('u_off')).toBe(false);
    TraceContext.run({ traceId: 'req_e', userId: 'u_off' }, () => {
      signals.emit('llm.call', call());
    });
    await sleep(10);
    expect(repo.modelCalls).toEqual([]);
  });

  it('运行内：压缩调用挂在当前步；工具里的非流式调用记成 metadata 并挂到该工具调用；用量累计到运行', async () => {
    const telemetry = await recorder.runStarted({
      runId: 'run_1',
      parentRunId: null,
      conversationId: 'conv_1',
      traceId: 'req_1',
      workDir: '/tmp/ws_abc',
      modelId: 'fake:chat',
      preset: 'coding',
      params: {},
      budget: {},
      submittedAt: new Date(),
      loadMs: 1,
    });
    await TraceContext.run(
      { traceId: 'req_1', runId: 'run_1', conversationId: 'conv_1' },
      async () => {
        telemetry.mark('stepStart');
        telemetry.observe({
          type: 'tool_call',
          callId: 'tc_1',
          toolName: 'document_metadata_extract',
          toolArgs: {},
          runId: 'run_1',
          at: Date.now(),
        } as EnrichedEvent);
        signals.emit(
          'llm.call',
          call({
            kind: 'compaction',
            modelId: 'fake:chat',
            promptTokens: 10,
            completionTokens: 2,
            estPromptTokens: 0,
            estCompletionTokens: 0,
            units: null,
          }),
        );
      },
    );
    await recorder.finalize('run_1', {
      status: 'completed',
      endErrorCode: null,
      cancelSource: null,
    });
    expect(repo.modelCalls).toHaveLength(1);
    expect(repo.modelCalls[0]).toMatchObject({
      runId: 'run_1',
      stepSeq: 1,
      toolCallId: 'tc_1',
      kind: 'metadata',
      promptTokens: 10,
      completionTokens: 2,
      usageSource: 'provider',
    });
    // 用量累计到运行：终态行带着它
    expect(repo.updates.at(-1)).toMatchObject({
      promptTokens: 10,
      completionTokens: 2,
      usageSource: 'provider',
    });
  });

  it('写失败只计数，不抛进调用方', async () => {
    repo.fail = true;
    TraceContext.run({ traceId: 'req_e' }, () => {
      signals.emit('llm.call', call());
    });
    await sleep(10);
    expect(errorLog.mock.calls[0]![1]).toMatchObject({
      scope: 'record',
      kind: 'modelCall',
    });
  });
});
