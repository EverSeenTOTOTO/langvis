import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Logger from '@/server/utils/logger';
import { RunRecorder } from '@/server/modules/observability/application/run-recorder';
import type { RunRecordRepositoryPort } from '@/server/modules/observability/domain/port/run-record.repository.port';
import type {
  RunStartInfo,
  RunOutcome,
} from '@/server/modules/observability/domain/port/observability.port';
import { TraceContext } from '@/server/utils/trace-context';
import { recordErr } from '@/server/utils/record-err';
import { signals } from '@/server/shared/signal';
import type { EnrichedEvent } from '@/shared/types/events';
import type {
  RunCompaction,
  RunModelCall,
  RunRecord,
  RunStep,
} from '@/shared/types/observability';
import type { RunToolCall } from '@/shared/entities/RunToolCall';
import {
  noopTelemetry,
  type RunTelemetry,
} from '@/server/shared/run-telemetry';

// 运行记录器的记账规则：「失败节点必有日志」的兜底、慢查询入步、子运行挂父、看门狗收尾、刷写超时。
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

class FakeRepo implements RunRecordRepositoryPort {
  runs: RunRecord[] = [];
  steps: RunStep[] = [];
  toolCalls: RunToolCall[] = [];
  compactions: RunCompaction[] = [];
  modelCalls: RunModelCall[] = [];
  markedIncomplete: string[] = [];
  deletedRoots: string[] = [];
  /** 步写入挂起的时长：超过 flushTimeoutMs 就是刷写超时用例。 */
  stepDelayMs = 0;
  failSteps = false;

  async insertRun(row: RunRecord): Promise<void> {
    this.runs.push({ ...row });
  }
  async updateRunIfRunning(id: string, patch: Partial<RunRecord>) {
    const row = this.runs.find(r => r.id === id);
    if (!row || row.status !== 'running') return false;
    Object.assign(row, patch);
    return true;
  }
  async markIncomplete(id: string): Promise<void> {
    this.markedIncomplete.push(id);
  }
  async insertSteps(rows: RunStep[]): Promise<void> {
    if (this.stepDelayMs) await sleep(this.stepDelayMs);
    if (this.failSteps) throw new Error('connection terminated');
    this.steps.push(...rows);
  }
  async insertModelCalls(rows: RunModelCall[]): Promise<void> {
    this.modelCalls.push(...rows);
  }
  async insertToolCalls(rows: RunToolCall[]): Promise<void> {
    this.toolCalls.push(...rows);
  }
  async insertCompactions(rows: RunCompaction[]): Promise<void> {
    this.compactions.push(...rows);
  }
  async upsertRequestTrace(): Promise<void> {}
  async deleteByRootJob(rootJobId: string): Promise<number> {
    this.deletedRoots.push(rootJobId);
    const n = this.runs.filter(r => r.rootJobId === rootJobId).length;
    this.runs = this.runs.filter(r => r.rootJobId !== rootJobId);
    return n;
  }
  async countRunningOrphans(): Promise<number> {
    return 0;
  }
  async latestJobRunUsage() {
    return null;
  }
}

let repo: FakeRepo;
let recorder: RunRecorder;
let enabled = true;
const errorLog = vi.spyOn(Logger, 'error').mockImplementation(() => undefined);
const warnLog = vi.spyOn(Logger, 'warn').mockImplementation(() => undefined);

const startInfo = (
  runId: string,
  parentRunId: string | null = null,
): RunStartInfo => ({
  runId,
  parentRunId,
  conversationId: 'conv_1',
  traceId: 'req_t1',
  workDir: '/tmp/ws_abc',
  modelId: 'fake:chat',
  preset: 'coding',
  params: {},
  budget: {},
  submittedAt: parentRunId ? null : new Date(),
  loadMs: 3,
});

/** 事件去掉执行器补的两个字段：按联合成员逐个 Omit，判别字段各自的键才留得住。 */
type EventInput<T> = T extends unknown ? Omit<T, 'runId' | 'at'> : never;
type RunEventInput = EventInput<EnrichedEvent>;

const ev = (e: RunEventInput, runId: string): EnrichedEvent =>
  ({ ...e, runId, at: Date.now() }) as EnrichedEvent;

const COMPLETED: RunOutcome = {
  status: 'completed',
  endErrorCode: null,
  cancelSource: null,
};

/** 一步：模型调了一个工具，然后按传入的事件收尾。 */
function step(telemetry: RunTelemetry, runId: string, events: RunEventInput[]) {
  telemetry.mark('stepStart');
  telemetry.meta({ viewTokens: 100, viewWindowTokens: 1000 });
  telemetry.mark('projected');
  telemetry.mark('chatStart');
  telemetry.mark('chatDone');
  telemetry.mark('committed');
  telemetry.mark('parsed');
  telemetry.mark('reviewed');
  telemetry.observe(
    ev(
      { type: 'tool_call', callId: 'tc_1', toolName: 'bash', toolArgs: {} },
      runId,
    ),
  );
  for (const e of events) telemetry.observe(ev(e, runId));
  telemetry.mark('toolsDone');
}

const scopes = (mock: typeof errorLog) =>
  mock.mock.calls.map(([, meta]) => (meta as { scope?: string }).scope);

beforeEach(async () => {
  errorLog.mockClear();
  warnLog.mockClear();
  enabled = true;
  repo = new FakeRepo();
  recorder = new RunRecorder(
    repo,
    {
      findById: async () => ({
        userId: 'u_obs',
        source: 'web',
        workspacePath: '/tmp/ws_abc',
      }),
    } as never,
    { findByUserId: async () => ({ observabilityEnabled: enabled }) } as never,
  );
});
afterEach(() => recorder.onModuleDestroy());

describe('RunRecorder —— 失败节点必有日志', () => {
  it('工具失败没人在现场记 → 记录器补一条带 callId 的；现场记了 → 不重复', async () => {
    const telemetry = await TraceContext.run({ traceId: 'req_t1' }, () =>
      recorder.runStarted(startInfo('run_1')),
    );
    await TraceContext.run({ traceId: 'req_t1', runId: 'run_1' }, async () => {
      step(telemetry, 'run_1', [
        {
          type: 'tool_error',
          callId: 'tc_1',
          toolName: 'bash',
          error: 'Command exited 1',
          code: 'internal',
          category: 'execution',
        },
      ]);
    });
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(errorLog.mock.calls[0]![0]).toBe(
      'Tool call failed: Command exited 1',
    );
    expect(errorLog.mock.calls[0]![1]).toMatchObject({
      scope: 'tool',
      callId: 'tc_1',
      category: 'execution',
      backfill: true,
    });

    const telemetry2 = await recorder.runStarted(startInfo('run_2'));
    await TraceContext.run({ traceId: 'req_t1', runId: 'run_2' }, async () => {
      errorLog.mockClear();
      recordErr(
        'tool',
        new Error('bad args'),
        { callId: 'tc_1', tool: 'bash', category: 'invalid_input' },
        { level: 'warn' },
      );
      step(telemetry2, 'run_2', [
        {
          type: 'tool_error',
          callId: 'tc_1',
          toolName: 'bash',
          error: 'bad args',
          code: 'internal',
          category: 'invalid_input',
        },
      ]);
    });
    expect(errorLog).not.toHaveBeenCalled();
    expect(warnLog).toHaveBeenCalledTimes(1);
    expect(scopes(warnLog)).toEqual(['tool']);
  });

  it('运行失败 / 中断：现场没记就补（failed 记 error，interrupted 记 warn）；完成与用户取消不补', async () => {
    // 执行器现场记了 → 不补
    const t1 = await recorder.runStarted(startInfo('run_f1'));
    await TraceContext.run({ traceId: 'req_t1', runId: 'run_f1' }, async () => {
      recordErr('run', new Error('LLM call failed'), { runId: 'run_f1' });
      step(t1, 'run_f1', [
        { type: 'error', error: 'LLM call failed', code: 'internal' },
      ]);
    });
    errorLog.mockClear();
    await recorder.finalize('run_f1', COMPLETED);
    expect(errorLog).not.toHaveBeenCalled();
    expect(repo.runs[0]!.status).toBe('failed');

    // 别的路径让运行失败（没人记）→ 记录器补 error
    const t2 = await recorder.runStarted(startInfo('run_f2'));
    step(t2, 'run_f2', [{ type: 'error', error: 'No response from model' }]);
    errorLog.mockClear();
    await recorder.finalize('run_f2', COMPLETED);
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(errorLog.mock.calls[0]![0]).toBe(
      'Run failed: No response from model',
    );
    expect(errorLog.mock.calls[0]![1]).toMatchObject({
      scope: 'run',
      runId: 'run_f2',
      status: 'failed',
      backfill: true,
    });

    // 基础设施错误 → interrupted：warn，不是 error
    const t3 = await recorder.runStarted(startInfo('run_f3'));
    step(t3, 'run_f3', [
      { type: 'error', error: 'socket hang up', code: 'provider' },
    ]);
    warnLog.mockClear();
    await recorder.finalize('run_f3', COMPLETED);
    expect(warnLog.mock.calls[0]![0]).toBe('Run failed: socket hang up');
    expect(warnLog.mock.calls[0]![1]).toMatchObject({
      scope: 'run',
      status: 'interrupted',
      endErrorCode: 'provider',
    });

    // 租约丢失的取消 → interrupted/watchdog，补 warn 说明原因
    const t4 = await recorder.runStarted(startInfo('run_f4'));
    step(t4, 'run_f4', [
      { type: 'cancelled', reason: 'lease lost: reclaimed by watchdog' },
    ]);
    warnLog.mockClear();
    await recorder.finalize('run_f4', COMPLETED);
    expect(warnLog.mock.calls[0]![1]).toMatchObject({
      scope: 'run',
      status: 'interrupted',
    });
    expect(warnLog.mock.calls[0]![0]).toContain('lease lost');
    expect(warnLog.mock.calls[0]![1].error.stack).toBeNull();

    // 用户取消、正常完成：不是失败节点，不补
    warnLog.mockClear();
    errorLog.mockClear();
    const t5 = await recorder.runStarted(startInfo('run_c5'));
    step(t5, 'run_c5', [{ type: 'cancelled', reason: 'cancelled by user' }]);
    warnLog.mockClear();
    await recorder.finalize('run_c5', COMPLETED);
    expect(repo.runs.at(-1)).toMatchObject({
      status: 'cancelled',
      cancelSource: 'user',
    });
    const t6 = await recorder.runStarted(startInfo('run_c6'));
    step(t6, 'run_c6', [{ type: 'final' }]);
    await recorder.finalize('run_c6', COMPLETED);
    expect(warnLog).not.toHaveBeenCalled();
    expect(errorLog).not.toHaveBeenCalled();
  });

  it('解析失败：循环现场记了 warn 就不补；没记就补一条带 stepSeq 的', async () => {
    const t1 = await recorder.runStarted(startInfo('run_p1'));
    await TraceContext.run({ traceId: 'req_t1', runId: 'run_p1' }, async () => {
      recordErr(
        'parse',
        new Error('missing <tool_call>'),
        {},
        { level: 'warn' },
      );
      t1.mark('stepStart');
      t1.meta({
        parseFailed: true,
        parseError: 'missing <tool_call>',
        rawText: 'xx',
      });
    });
    warnLog.mockClear();
    await recorder.finalize('run_p1', COMPLETED);
    expect(warnLog).not.toHaveBeenCalled();
    expect(repo.runs[0]!.parseFailures).toBe(1);

    const t2 = await recorder.runStarted(startInfo('run_p2'));
    t2.mark('stepStart');
    t2.meta({ parseFailed: true, parseError: 'no input', rawText: 'yyy' });
    await recorder.finalize('run_p2', COMPLETED);
    expect(warnLog.mock.calls[0]![0]).toBe('Parse failed: no input');
    expect(warnLog.mock.calls[0]![1]).toMatchObject({
      scope: 'parse',
      stepSeq: 1,
      rawTextChars: 3,
      backfill: true,
    });
  });

  it('看门狗收回（本进程有状态）：记录 interrupted/watchdog/incomplete，看门狗记过就不再补', async () => {
    const t = await recorder.runStarted(startInfo('run_w1'));
    t.mark('stepStart');
    recordErr(
      'job',
      new Error('worker lease expired'),
      { jobId: 'run_w1', runId: 'run_w1' },
      { level: 'warn' },
    );
    warnLog.mockClear();
    await recorder.closeInterrupted('run_w1', null);
    expect(warnLog).not.toHaveBeenCalled();
    expect(repo.runs[0]).toMatchObject({
      status: 'interrupted',
      cancelSource: 'watchdog',
      incomplete: true,
    });

    const t2 = await recorder.runStarted(startInfo('run_w2'));
    t2.mark('stepStart');
    await recorder.closeInterrupted('run_w2', 'ECONNRESET');
    expect(repo.runs[1]).toMatchObject({
      status: 'interrupted',
      endErrorCode: 'ECONNRESET',
      incomplete: true,
    });
    expect(warnLog.mock.calls.at(-1)![1]).toMatchObject({
      scope: 'run',
      status: 'interrupted',
      backfill: true,
    });
  });

  it('别的实例收回（没有状态）：只走库的守卫 UPDATE，不补日志', async () => {
    repo.runs.push({ id: 'run_gone', status: 'running' } as RunRecord);
    await recorder.closeInterrupted('run_gone', null);
    expect(repo.runs[0]).toMatchObject({
      status: 'interrupted',
      incomplete: true,
    });
    expect(warnLog).not.toHaveBeenCalled();
  });

  it('开关关着：记录器没有状态、不登记也不兜底，现场的失败日志照常写出', async () => {
    enabled = false;
    const telemetry = await recorder.runStarted(startInfo('run_off'));
    expect(telemetry).toBe(noopTelemetry);
    await TraceContext.run(
      { traceId: 'req_t1', runId: 'run_off' },
      async () => {
        recordErr('tool', new Error('boom'), {
          callId: 'tc_1',
          category: 'execution',
        });
        telemetry.observe(
          ev({ type: 'error', error: 'No response from model' }, 'run_off'),
        );
      },
    );
    await recorder.finalize('run_off', COMPLETED);
    // 只有现场那一条；没有记录器，就没有登记也没有补记，也没有任何行
    expect(errorLog).toHaveBeenCalledTimes(1);
    expect(errorLog.mock.calls[0]![1]).toMatchObject({
      scope: 'tool',
      callId: 'tc_1',
    });
    expect(errorLog.mock.calls[0]![1]).not.toHaveProperty('backfill');
    expect(repo.runs).toEqual([]);
  });
});

describe('RunRecorder —— 记账', () => {
  it('慢查询只在运行上下文里计入当前步，上限 10 条；步落库带上它们，九段之和等于步长', async () => {
    const t = await recorder.runStarted(startInfo('run_s1'));
    await TraceContext.run({ traceId: 'req_t1', runId: 'run_s1' }, async () => {
      t.mark('stepStart');
      for (let i = 0; i < 12; i++) {
        signals.emit('db.slowQuery', { ms: 200 + i, sql: `SELECT ${i}` });
      }
    });
    signals.emit('db.slowQuery', { ms: 999, sql: 'SELECT outside' });
    t.mark('projected');
    t.mark('chatStart');
    t.mark('chatDone');
    t.mark('toolsDone');
    await recorder.finalize('run_s1', COMPLETED);
    const s = repo.steps[0]!;
    expect(s.slowQueries).toHaveLength(10);
    expect(s.slowQueries.at(-1)).toEqual({ ms: 209, sql: 'SELECT 9' });
    const sum =
      s.projectMs +
      s.chatTtftMs +
      s.chatStreamMs +
      s.parseMs +
      s.guardMs +
      s.toolsMs +
      s.persistMs +
      s.pushMs +
      s.otherMs;
    expect(sum).toBe(s.totalMs);
    expect(s.otherMs).toBeGreaterThanOrEqual(0);
    expect(s).toMatchObject({ parseFailed: false, guardDecision: 'pass' });
    expect(repo.toolCalls).toEqual([]);
  });

  it('工具调用行：失败类别、错误码、耗时、ask_user 的代答人都落行', async () => {
    const t = await recorder.runStarted(startInfo('run_t1'));
    await TraceContext.run({ traceId: 'req_t1', runId: 'run_t1' }, async () => {
      t.mark('stepStart');
      t.observe(
        ev(
          {
            type: 'tool_call',
            callId: 'tc_a',
            toolName: 'ask_user',
            toolArgs: { q: '?' },
          },
          'run_t1',
        ),
      );
      await sleep(5);
      signals.emit('hitl.submitted', {
        runId: 'run_t1',
        userId: 'u_answer',
        action: 'submit',
      });
      t.observe(
        ev(
          {
            type: 'tool_result',
            callId: 'tc_a',
            toolName: 'ask_user',
            output: 'ans',
          },
          'run_t1',
        ),
      );
      t.observe(
        ev(
          {
            type: 'tool_call',
            callId: 'tc_b',
            toolName: 'bash',
            toolArgs: { cmd: 'ls' },
          },
          'run_t1',
        ),
      );
      t.observe(
        ev(
          {
            type: 'tool_error',
            callId: 'tc_b',
            toolName: 'bash',
            error: 'timed out',
            code: 'timeout',
            category: 'timeout',
          },
          'run_t1',
        ),
      );
      t.observe(
        ev(
          {
            type: 'observation',
            content: '...',
            tool: 'bash',
            digest: { cmd: 'ls' },
          },
          'run_t1',
        ),
      );
      t.mark('toolsDone');
    });
    await recorder.finalize('run_t1', COMPLETED);
    expect(repo.toolCalls.map(c => c.id)).toEqual(['tc_a', 'tc_b']);
    expect(repo.toolCalls[0]).toMatchObject({
      name: 'ask_user',
      status: 'completed',
      answeredBy: 'u_answer',
      stepSeq: 1,
      args: { q: '?' },
    });
    expect(repo.toolCalls[0]!.durationMs).toBeGreaterThanOrEqual(4);
    expect(repo.toolCalls[1]).toMatchObject({
      status: 'failed',
      failureCategory: 'timeout',
      errorCode: 'timeout',
      error: 'timed out',
      digest: { cmd: 'ls' },
    });
    expect(repo.runs[0]!.toolCalls).toBe(2);
  });

  it('压缩行连到压缩那次模型调用', async () => {
    const t = await recorder.runStarted(startInfo('run_k1'));
    await TraceContext.run({ traceId: 'req_t1', runId: 'run_k1' }, async () => {
      t.mark('stepStart');
      recorder.applyModelCall(
        'run_k1',
        {
          promptTokens: 10,
          completionTokens: 5,
          cachedTokens: null,
          estPromptTokens: 0,
          estCompletionTokens: 0,
          source: 'provider',
        },
        null,
        { id: 'mc_cmp', durationMs: 42 },
      );
      t.observe(
        ev(
          {
            type: 'context_compacted',
            scope: 'conversation',
            beforeTokens: 900,
            afterTokens: 100,
          },
          'run_k1',
        ),
      );
      t.observe(
        ev(
          {
            type: 'compact',
            content: '[compacted history …]',
            cut: 7,
            archivePath: '.langvis/archive/x.md',
          },
          'run_k1',
        ),
      );
      t.mark('toolsDone');
    });
    await recorder.finalize('run_k1', COMPLETED);
    expect(repo.compactions[0]).toMatchObject({
      stepSeq: 1,
      scope: 'conversation',
      beforeTokens: 900,
      afterTokens: 100,
      cutSeq: 7,
      modelCallId: 'mc_cmp',
      durationMs: 42,
    });
    expect(repo.runs[0]!.promptTokens).toBe(10);
    expect(repo.runs[0]!.usageSource).toBe('provider');
  });

  it('子运行挂父：rootJobId 继承、jobId 为空；删根作业连带删全家的缓冲', async () => {
    const parent = await recorder.runStarted(startInfo('run_root'));
    const child = await recorder.runStarted(startInfo('run_child', 'run_root'));
    const grandchild = await recorder.runStarted(
      startInfo('run_gchild', 'run_child'),
    );
    expect(
      repo.runs.map(r => [r.id, r.rootJobId, r.jobId, r.parentRunId]),
    ).toEqual([
      ['run_root', 'run_root', 'run_root', null],
      ['run_child', 'run_root', null, 'run_root'],
      ['run_gchild', 'run_root', null, 'run_child'],
    ]);
    child.io('persist', 3);
    grandchild.io('push', 4);
    await recorder.deleteByRootJob('run_root');
    expect(repo.deletedRoots).toEqual(['run_root']);
    // 缓冲清了：终态刷写不再写任何行
    const before = repo.runs.length;
    await recorder.finalize('run_root', COMPLETED);
    await recorder.finalize('run_child', COMPLETED);
    parent.io('persist', 1);
    expect(repo.runs).toHaveLength(before);
    expect(repo.runs.some(r => r.status !== 'running')).toBe(false);
  });

  it('写失败只计数并记一条 record 失败日志，不抛进业务', async () => {
    repo.failSteps = true;
    const t = await recorder.runStarted(startInfo('run_x1'));
    t.mark('stepStart');
    t.mark('toolsDone');
    await expect(
      recorder.finalize('run_x1', COMPLETED),
    ).resolves.toBeUndefined();
    expect(recorder.recordsLost).toBe(1);
    expect(errorLog.mock.calls.at(-1)![1]).toMatchObject({
      scope: 'record',
      kind: 'run',
      runId: 'run_x1',
    });
    expect(repo.runs[0]!.status).toBe('completed');
  });

  it('刷写超时：finalize 在上限内返回、计数并标 incomplete；迟到的行照常落库', async () => {
    repo.stepDelayMs = 2600;
    const t = await recorder.runStarted(startInfo('run_slow'));
    t.mark('stepStart');
    t.mark('toolsDone');
    const startedAt = Date.now();
    await recorder.finalize('run_slow', COMPLETED);
    const elapsed = Date.now() - startedAt;
    expect(elapsed).toBeGreaterThanOrEqual(1900);
    // 上限是刷写超时(2s)而不是链的 2.6s：机器卡顿只允许把时间往后推,不允许等到链
    expect(elapsed).toBeLessThan(2600);
    expect(recorder.flushTimeouts).toBe(1);
    expect(recorder.lastFlushMs).toBeGreaterThanOrEqual(1900);
    // 作业此刻已经可以终态；记录的终态行与迟到的步都在链上，进程活着就落完
    await sleep(900);
    expect(repo.steps).toHaveLength(1);
    expect(repo.runs[0]!.status).toBe('completed');
    expect(repo.markedIncomplete).toEqual(['run_slow']);
  }, 10_000);
});
