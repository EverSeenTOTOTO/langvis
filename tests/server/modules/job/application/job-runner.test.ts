import { describe, it, expect, vi } from 'vitest';
import {
  JobRunner,
  extractPartial,
} from '@/server/modules/job/application/job-runner';
import { MemoryJobStreamStore } from '@/server/modules/job/infrastructure/job-stream.memory';
import { MemoryJobChannels } from '@/server/modules/job/infrastructure/job-channels.memory';
import type {
  ConversationServicePort,
  ConversationEventRepositoryPort,
  JobRepositoryPort,
} from '@/server/modules/conversation/contracts';
import type {
  AgentEnginePort,
  LaunchParams,
} from '@/server/modules/agent/contracts';
import type { AgentPromptPort } from '@/server/modules/agent/contracts';
import type { EnrichedEvent, RunEvent } from '@/shared/types/events';
import type { Job } from '@/shared/types/job';

const FINAL =
  '<tool_call><tool>response_user</tool><input><message>ok</message></input></tool_call>';
const ev = (e: RunEvent): EnrichedEvent => ({ runId: 'job_1', at: 0, ...e });

function runningJob(): Job {
  return {
    id: 'job_1',
    conversationId: 'conv_1',
    turnId: 'evt_turn',
    payload: null,
    attempt: 1,
    status: 'running',
    reason: null,
    owner: 'inst_test',
    leaseExpiresAt: new Date(Date.now() + 10_000),
    cancelRequested: false,
    clientRequestId: null,
    ttftMs: null,
    tokens: null,
    upstreamResponseId: null,
    errorCode: null,
    createdAt: new Date(0),
    startedAt: new Date(0),
    finishedAt: null,
  };
}

interface SetupOpts {
  events?: EnrichedEvent[];
  launchThrows?: Error;
  finalizeOk?: boolean;
  heartbeatOk?: boolean;
}

// 运行器契约:完整轮次先落库再进流;终态 = 维护 → 单事务 → 流尾追加终态 → TTL → 广播。
function setup(opts: SetupOpts = {}) {
  const calls: string[] = [];
  const launches: LaunchParams[] = [];
  const engine = {
    launch: vi.fn((params: LaunchParams) => {
      launches.push(params);
      if (opts.launchThrows) throw opts.launchThrows;
      return (async function* (): AsyncGenerator<EnrichedEvent> {
        for (const e of opts.events ?? []) yield e;
      })();
    }),
    cancel: vi.fn(() => true),
  };
  const stream = new MemoryJobStreamStore();
  const expire = vi.spyOn(stream, 'expire');
  const channels = new MemoryJobChannels();
  const notices: unknown[] = [];
  channels.onConversation('conv_1', n => notices.push(n));
  const appended: Array<{ cid: string; rows: Array<Record<string, unknown>> }> =
    [];
  const eventRepo = {
    append: vi.fn(async (cid: string, rows: Array<Record<string, unknown>>) => {
      appended.push({ cid, rows });
      return rows.map((r, i) => ({
        ...r,
        id: `evt_${appended.length}_${i}`,
        seq: i + 1,
      }));
    }),
    findByConversationId: vi.fn().mockResolvedValue([]),
  } as unknown as ConversationEventRepositoryPort;
  const finalizes: unknown[] = [];
  const conversation = {
    resolveRuntimeConfig: vi.fn(async () => {
      calls.push('config');
      return {};
    }),
    resolveWorkspace: vi.fn(async () => '/tmp/w'),
    runTurnEndMaintenance: vi.fn(async () => {
      calls.push('maintenance');
      return [];
    }),
    finalizeTurn: vi.fn(async (p: unknown) => {
      calls.push('finalize');
      finalizes.push(p);
      return opts.finalizeOk ?? true;
    }),
    recordTerminal: vi.fn(async () => {
      calls.push('recordTerminal');
    }),
  } as unknown as ConversationServicePort;
  const jobRepo = {
    heartbeat: vi.fn().mockResolvedValue(opts.heartbeatOk ?? true),
  } as unknown as JobRepositoryPort;
  const prompt = {
    getSystemPrompt: async () => 'SYS',
    buildToolSet: () => ({}),
  } as unknown as AgentPromptPort;
  const registry = { resolveContextSize: () => 128_000 } as never;
  const runner = new JobRunner(
    engine as unknown as AgentEnginePort,
    stream,
    channels,
    conversation,
    eventRepo,
    jobRepo,
    prompt,
    registry,
    'inst_test',
  );
  return {
    runner,
    engine,
    stream,
    expire,
    notices,
    appended,
    finalizes,
    calls,
    launches,
    conversation,
  };
}

async function run(job = runningJob()) {
  await runner_of(job);
}
// 直接跑(绕过 start() 的后台语义),便于断言完成后的状态。
let _runner!: JobRunner;
function bind(runner: JobRunner) {
  _runner = runner;
}
async function runner_of(job: Job) {
  await (_runner as unknown as { run(job: Job): Promise<void> }).run(job);
}

describe('JobRunner —— 事件分流与终态收尾', () => {
  it('完成:轮次先落库(带 responseId)再进流;流以 final 收尾;维护先于终态事务;广播 job_ended 并设 TTL', async () => {
    const s = setup({
      events: [
        ev({ type: 'start' }),
        ev({ type: 'text_chunk', content: 'Hel' }),
        ev({ type: 'round', content: FINAL, responseId: 'chatcmpl_1' }),
        ev({ type: 'final' }),
      ],
    });
    bind(s.runner);
    await run();

    // 落库:只有 round 工件进事件日志
    expect(s.appended).toHaveLength(1);
    expect(s.appended[0]!.rows[0]).toMatchObject({
      type: 'assistant_output',
      runId: 'job_1',
      payload: { content: FINAL, responseId: 'chatcmpl_1' },
    });

    // 流:text_chunk 在、round 不在、终态在最后
    const entries = await s.stream.read('job_1');
    expect(entries.map(e => e.event.type)).toEqual([
      'start',
      'text_chunk',
      'final',
    ]);
    expect(entries.at(-1)!.event.runId).toBe('job_1');

    // 顺序:维护 → 终态事务
    expect(s.calls).toEqual(['config', 'maintenance', 'finalize']);
    expect(s.finalizes[0]).toMatchObject({
      status: 'completed',
      job: { id: 'job_1' },
    });
    expect((s.finalizes[0] as { partial?: string }).partial).toBeUndefined();

    expect(s.expire).toHaveBeenCalledWith('job_1', 24 * 60 * 60);
    expect(s.notices).toEqual([
      {
        kind: 'job_ended',
        jobId: 'job_1',
        turnId: 'evt_turn',
        status: 'completed',
      },
    ]);
    // 种子装配参数
    expect(s.launches[0]).toMatchObject({
      runId: 'job_1',
      workDir: '/tmp/w',
      seedBase: 2,
      interactive: true,
    });
  });

  it('确定性失败:半截文本随终态事务落库,errorCode 透传,流以 error 收尾', async () => {
    const s = setup({
      events: [
        ev({ type: 'text_chunk', content: 'half ans' }),
        ev({ type: 'error', error: 'bad envelope', code: 'parse' }),
      ],
    });
    bind(s.runner);
    await run();

    expect(s.finalizes[0]).toMatchObject({
      status: 'failed',
      reason: 'bad envelope',
      errorCode: 'parse',
      partial: 'half ans',
    });
    expect((await s.stream.read('job_1')).at(-1)!.event.type).toBe('error');
    expect(s.notices[0]).toMatchObject({ kind: 'job_ended', status: 'failed' });
  });

  it('上游基础设施错误(断流/超时/限流)→ interrupted,保留半截(可重试)', async () => {
    for (const code of ['provider', 'timeout', 'rate_limited']) {
      const s = setup({
        events: [
          ev({ type: 'text_chunk', content: 'half' }),
          ev({ type: 'error', error: 'stream broke', code: code as never }),
        ],
      });
      bind(s.runner);
      await run();
      expect(s.finalizes[0]).toMatchObject({
        status: 'interrupted',
        errorCode: code,
        partial: 'half',
      });
    }
  });

  it('取消:以 cancelled 收尾并带原因', async () => {
    const s = setup({
      events: [ev({ type: 'cancelled', reason: 'user cancelled' })],
    });
    bind(s.runner);
    await run();
    expect(s.finalizes[0]).toMatchObject({
      status: 'cancelled',
      reason: 'user cancelled',
    });
  });

  it('引擎异常结束(无终态事件)→ interrupted;启动即抛 → failed', async () => {
    const s = setup({
      events: [ev({ type: 'text_chunk', content: 'partial' })],
    });
    bind(s.runner);
    await run();
    expect(s.finalizes[0]).toMatchObject({
      status: 'interrupted',
      partial: 'partial',
    });

    const s2 = setup({ launchThrows: new Error('seed exploded') });
    bind(s2.runner);
    await run();
    expect(s2.finalizes[0]).toMatchObject({
      status: 'failed',
      reason: 'seed exploded',
    });
  });

  it('终态事务未过守卫(已被看门狗收敛)→ 不向流追加终态、不广播', async () => {
    const s = setup({
      finalizeOk: false,
      events: [ev({ type: 'text_chunk', content: 'x' }), ev({ type: 'final' })],
    });
    bind(s.runner);
    await run();
    expect((await s.stream.read('job_1')).map(e => e.event.type)).toEqual([
      'text_chunk',
    ]);
    expect(s.notices).toEqual([]);
    expect(s.expire).not.toHaveBeenCalled();
  });

  it('租约丢失:取消引擎且不做终态(收尾归看门狗)', async () => {
    const s = setup({ heartbeatOk: false });
    s.runner.heartbeatMs = 2;
    bind(s.runner);
    // 引擎产出很慢,给心跳机会先失败
    const slow = {
      ...s.engine,
      launch: () =>
        (async function* () {
          await new Promise(r => setTimeout(r, 20));
          yield ev({ type: 'final' });
        })(),
    };
    const runner2 = new JobRunner(
      slow as unknown as AgentEnginePort,
      s.stream,
      new MemoryJobChannels(),
      s.conversation,
      {
        append: vi.fn(),
        findByConversationId: vi.fn().mockResolvedValue([]),
      } as never,
      { heartbeat: vi.fn().mockResolvedValue(false) } as never,
      { getSystemPrompt: async () => 'SYS', buildToolSet: () => ({}) } as never,
      { resolveContextSize: () => 128_000 } as never,
      'inst_test',
    );
    runner2.heartbeatMs = 2;
    await (runner2 as unknown as { run(job: Job): Promise<void> }).run(
      runningJob(),
    );
    expect(slow.cancel).toHaveBeenCalledWith('job_1', 'lease lost');
    expect(s.finalizes).toEqual([]);
  });
});

describe('extractPartial —— 流上在途轮次的半截文本', () => {
  it('取最后一个 round 之后的 text_chunk', async () => {
    const store = new MemoryJobStreamStore();
    await store.append('job_1', [
      ev({ type: 'text_chunk', content: 'stale' }),
      ev({ type: 'round', content: 'R' }),
      ev({ type: 'text_chunk', content: 'a' }),
      ev({ type: 'thought', content: '...' }),
      ev({ type: 'text_chunk', content: 'b' }),
    ]);
    expect(await extractPartial(store, 'job_1')).toBe('ab');
  });

  it('没有半截 → undefined', async () => {
    const store = new MemoryJobStreamStore();
    await store.append('job_1', [ev({ type: 'final' })]);
    expect(await extractPartial(store, 'job_1')).toBeUndefined();
  });
});
