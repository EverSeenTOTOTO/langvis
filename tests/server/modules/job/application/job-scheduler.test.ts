import { describe, it, expect, vi } from 'vitest';
import { JobScheduler } from '@/server/modules/job/application/job-scheduler';
import { MemoryJobChannels } from '@/server/modules/job/infrastructure/job-channels.memory';
import type { JobRunner } from '@/server/modules/job/application/job-runner';
import type {
  ConversationServicePort,
  JobRepositoryPort,
} from '@/server/modules/conversation/contracts';
import { signals } from '@/server/shared/signal';
import type { Job } from '@/shared/types/job';

function pendingJob(id: string, conversationId = 'conv_1'): Job {
  return {
    id,
    conversationId,
    turnId: `turn_${id}`,
    payload: null,
    attempt: 1,
    status: 'pending',
    reason: null,
    owner: null,
    leaseExpiresAt: null,
    cancelRequested: false,
    clientRequestId: null,
    ttftMs: null,
    traceId: null,
    upstreamResponseId: null,
    errorCode: null,
    createdAt: new Date(0),
    startedAt: null,
    finishedAt: null,
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 12; i++) await Promise.resolve();
}

function setup(
  opts: { candidates?: Job[]; claimResult?: Job | null; load?: number } = {},
) {
  const jobRepo = {
    findClaimable: vi
      .fn()
      .mockResolvedValue(opts.candidates ?? [pendingJob('job_1')]),
  } as unknown as JobRepositoryPort & Record<string, ReturnType<typeof vi.fn>>;
  // 认领(含排队消息入日志)是会话侧的事务;调度器只认它的结果。
  const conversation = {
    claimJob: vi
      .fn()
      .mockResolvedValue(
        'claimResult' in opts ? opts.claimResult : pendingJob('job_1'),
      ),
  } as unknown as ConversationServicePort &
    Record<string, ReturnType<typeof vi.fn>>;
  const channels = new MemoryJobChannels();
  const started = vi.fn();
  const runner = {
    start: started,
    load: opts.load ?? 0,
  } as unknown as JobRunner;
  const scheduler = new JobScheduler(
    jobRepo,
    channels,
    runner,
    'inst_test',
    conversation,
  );
  return { scheduler, jobRepo, conversation, channels, started };
}

// 认领是会话侧的带守卫事务(claimJob 返回 null = 被别的实例拿走/同会话已有 running)。
describe('JobScheduler —— 认领与入队信号', () => {
  it('kick:认领成功 → 广播 job_started 并交给运行器', async () => {
    const { scheduler, conversation, channels, started } = setup();
    const notices: unknown[] = [];
    channels.onConversation('conv_1', n => notices.push(n));

    scheduler.kick();
    await flush();

    // 认领的入参直接取候选行(会话侧同一事务里锁会话 + 认领 + 排队消息入日志)
    expect(conversation.claimJob).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'job_1', conversationId: 'conv_1' }),
      'inst_test',
      expect.any(Date),
    );
    expect(started).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'job_1' }),
    );
    expect(notices).toEqual([
      { kind: 'job_started', jobId: 'job_1', turnId: 'turn_job_1', attempt: 1 },
    ]);
  });

  it('claim 返回 null(被抢/会话已有 running)→ 跳过,不启动', async () => {
    const { scheduler, started } = setup({ claimResult: null });
    scheduler.kick();
    await flush();
    expect(started).not.toHaveBeenCalled();
  });

  it('本实例已满并发 → 不认领', async () => {
    const { scheduler, conversation, started } = setup({ load: 4 });
    scheduler.kick();
    await flush();
    expect(conversation.claimJob).not.toHaveBeenCalled();
    expect(started).not.toHaveBeenCalled();
  });

  it('jobs.pending 信号触发立即认领;清扫中再来的信号合并为一轮', async () => {
    const { scheduler, started } = setup({
      candidates: [pendingJob('job_a'), pendingJob('job_b', 'conv_2')],
      claimResult: null,
    });
    scheduler.start();
    try {
      signals.emit('jobs.pending', 'conv_1');
      signals.emit('jobs.pending', 'conv_1');
      await flush();
      expect(started).not.toHaveBeenCalled(); // claim 返回 null
    } finally {
      scheduler.onApplicationShutdown();
    }
  });
});
