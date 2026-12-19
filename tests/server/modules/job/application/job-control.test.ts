import { describe, it, expect, vi } from 'vitest';
import { JobControl } from '@/server/modules/job/application/job-control';
import { MemoryJobChannels } from '@/server/modules/job/infrastructure/job-channels.memory';
import type { AgentEnginePort } from '@/server/modules/agent/contracts';
import type { JobRepositoryPort } from '@/server/modules/conversation/contracts';
import type { Job } from '@/shared/types/job';

// 两个实例共享一条通道(内存实现)模拟跨实例:实例 A 持有作业,实例 B 发起控制请求。
function makeInstance(channels: MemoryJobChannels, jobs: Job[] = []) {
  const engine = {
    cancel: vi.fn(() => false),
    submitInput: vi.fn(() => 'not_found' as const),
    inputStatus: vi.fn(() => null),
  };
  const jobRepo = {
    findById: vi.fn(async (id: string) => jobs.find(j => j.id === id) ?? null),
  } as unknown as JobRepositoryPort;
  const control = new JobControl(
    engine as unknown as AgentEnginePort,
    channels,
    jobRepo,
  );
  return { control, engine, jobRepo };
}

function runningJob(overrides: Partial<Job> = {}): Job {
  return {
    id: 'job_1',
    conversationId: 'conv_1',
    turnId: 'evt_turn',
    payload: null,
    attempt: 1,
    status: 'running',
    reason: null,
    owner: 'inst_a',
    leaseExpiresAt: new Date(Date.now() + 10_000),
    cancelRequested: false,
    clientRequestId: null,
    ttftMs: null,
    traceId: null,
    upstreamResponseId: null,
    errorCode: null,
    createdAt: new Date(0),
    startedAt: new Date(0),
    finishedAt: null,
    ...overrides,
  };
}

describe('JobControl —— 取消与 HITL 的跨实例路由', () => {
  it('取消本实例持有的作业:直达引擎,不发通道消息', () => {
    const channels = new MemoryJobChannels();
    const { control, engine } = makeInstance(channels);
    (engine.cancel as ReturnType<typeof vi.fn>).mockReturnValueOnce(true);
    control.requestCancel(runningJob(), 'user cancelled');
    expect(engine.cancel).toHaveBeenCalledWith('job_1', 'user cancelled');
  });

  it('取消别处持有的作业:经控制通道送达持有者', () => {
    const channels = new MemoryJobChannels();
    const holder = makeInstance(channels);
    const requester = makeInstance(channels);
    (holder.engine.cancel as ReturnType<typeof vi.fn>).mockReturnValueOnce(
      true,
    );

    requester.control.requestCancel(runningJob(), 'user cancelled');

    expect(holder.engine.cancel).toHaveBeenCalledWith(
      'job_1',
      'user cancelled',
    );
    expect(requester.engine.cancel).toHaveBeenCalledWith(
      'job_1',
      'user cancelled',
    ); // 先探本实例
  });

  it('HITL 提交:本实例持有 → 直达;别处持有 → 请求/应答拿到结果', async () => {
    const channels = new MemoryJobChannels();
    const holder = makeInstance(channels, [runningJob()]);
    const requester = makeInstance(channels, [runningJob()]);

    (holder.engine.submitInput as ReturnType<typeof vi.fn>).mockReturnValueOnce(
      'success',
    );
    expect(
      await requester.control.submitInput('job_1', { a: 1 }, 'submit', 'req_9'),
    ).toBe('success');
    // requestId（子 agent 上报的请求）原样到达持有实例的引擎
    expect(holder.engine.submitInput).toHaveBeenCalledWith(
      'job_1',
      { a: 1 },
      'submit',
      'req_9',
    );

    (holder.engine.inputStatus as ReturnType<typeof vi.fn>).mockReturnValueOnce(
      {
        exists: true,
        submitted: false,
        message: 'ok?',
        schema: {},
      },
    );
    expect(await requester.control.inputStatus('job_1', 'req_9')).toMatchObject(
      { exists: true },
    );
    expect(holder.engine.inputStatus).toHaveBeenCalledWith('job_1', 'req_9');
  });

  it('HITL:作业不在跑/租约过期/无人应答 → not_found(不挂起)', async () => {
    const channels = new MemoryJobChannels();
    const requester = makeInstance(channels, [
      runningJob({ leaseExpiresAt: new Date(Date.now() - 1) }),
    ]);
    expect(await requester.control.submitInput('job_1', {}, 'submit')).toBe(
      'not_found',
    );

    // 租约有效但无持有者:请求超时返回 null → not_found
    (
      requester.jobRepo.findById as ReturnType<typeof vi.fn>
    ).mockResolvedValueOnce(runningJob());
    vi.useFakeTimers();
    const pending = requester.control.submitInput('job_1', {}, 'submit');
    await vi.advanceTimersByTimeAsync(3_500);
    expect(await pending).toBe('not_found');
    vi.useRealTimers();
  });
});
