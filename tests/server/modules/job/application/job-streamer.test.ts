import { describe, it, expect, vi } from 'vitest';
import { JobStreamer } from '@/server/modules/job/application/job-streamer';
import { MemoryJobStreamStore } from '@/server/modules/job/infrastructure/job-stream.memory';
import { MemoryJobChannels } from '@/server/modules/job/infrastructure/job-channels.memory';
import type {
  ConversationServicePort,
  JobRepositoryPort,
} from '@/server/modules/conversation/contracts';
import type {
  EnrichedEvent,
  RunEvent,
  StreamFrame,
} from '@/shared/types/events';

// 流端点的连接语义(内存流/内存通道):回放、尾随、排队通知、空闲回收、游标失效。

function fakeSocket() {
  const chunks: string[] = [];
  const res = {
    writableEnded: false,
    writeHead: vi.fn(),
    write: vi.fn((chunk: string) => {
      chunks.push(chunk);
      return true;
    }),
    flush: vi.fn(),
    end: vi.fn(() => {
      res.writableEnded = true;
    }),
    on: vi.fn(),
  };
  const req = { on: vi.fn() };
  const frames = () =>
    chunks
      .join('')
      .split('\n\n')
      .filter(block => block.startsWith('data: '))
      .map(block => JSON.parse(block.slice(6)) as StreamFrame);
  return { req, res, frames };
}

const ev = (event: RunEvent): EnrichedEvent => ({
  runId: 'job_1',
  at: 0,
  ...event,
});

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await sleep(10);
  }
}

function setup(
  opts: { active?: unknown; since?: { jobId: string; seq: string } } = {},
) {
  const stream = new MemoryJobStreamStore();
  const channels = new MemoryJobChannels();
  const conversation = {
    activeJob: vi.fn().mockResolvedValue(opts.active ?? null),
    usageFrame: vi.fn().mockResolvedValue(null),
  } as unknown as ConversationServicePort &
    Record<string, ReturnType<typeof vi.fn>>;
  const jobRepo = {
    findById: vi.fn().mockResolvedValue(null),
  } as unknown as JobRepositoryPort & Record<string, ReturnType<typeof vi.fn>>;
  const streamer = new JobStreamer(stream, channels, conversation, jobRepo);
  const socket = fakeSocket();
  const attach = () =>
    streamer.attach({
      conversationId: 'conv_1',
      req: socket.req as never,
      res: socket.res as never,
      ...(opts.since ? { since: opts.since } : {}),
    });
  return { streamer, stream, channels, conversation, jobRepo, socket, attach };
}

const running = {
  jobId: 'job_1',
  turnId: 'evt_1',
  status: 'running',
  attempt: 1,
  owner: 'inst_a',
};

describe('JobStreamer —— 连接语义', () => {
  it('挂上在途作业:connected → job → 回放流(带 seq);终态事件后回到空闲', async () => {
    const { streamer, stream, socket, attach } = setup({ active: running });
    await stream.append('job_1', [ev({ type: 'start' })]);
    attach();
    await until(() => socket.frames().some(f => f.type === 'run_events'));

    expect(socket.frames()[0]).toEqual({ type: 'connected' });
    expect(socket.frames()[1]).toMatchObject({
      type: 'job',
      jobId: 'job_1',
      status: 'running',
    });
    const events = socket
      .frames()
      .flatMap(f => (f.type === 'run_events' ? f.events : []));
    expect(events[0]).toMatchObject({ type: 'start', runId: 'job_1' });
    expect(events[0]!.seq).toBeTruthy();

    // 尾随:挂上之后追加的增量继续下发,直到终态
    await stream.append('job_1', [
      ev({ type: 'text_chunk', content: 'hi' }),
      ev({ type: 'final' }),
    ]);
    await until(() =>
      socket
        .frames()
        .flatMap(f => (f.type === 'run_events' ? f.events : []))
        .some(e => e.type === 'final'),
    );
    const seqs = socket
      .frames()
      .flatMap(f => (f.type === 'run_events' ? f.events : []))
      .map(e => e.seq!);
    expect(seqs).toEqual([...new Set(seqs)]);
    streamer.onApplicationShutdown();
  });

  it('空闲超过阈值 → 下发 idle_close 并结束连接(客户端转轮询)', async () => {
    const { streamer, socket, attach } = setup();
    streamer.idleCloseMs = 60;
    attach();
    await until(() => socket.res.writableEnded);
    expect(socket.frames().at(-1)).toEqual({ type: 'idle_close' });
  });

  it('空闲期间收到排队通知 → 透传 queued 帧', async () => {
    const { streamer, channels, socket, attach } = setup();
    attach();
    await until(() => socket.frames().length > 0);
    channels.publishConversation('conv_1', {
      kind: 'queued',
      turnId: 'evt_q',
      content: 'later',
    });
    await until(() => socket.frames().some(f => f.type === 'queued'));
    expect(socket.frames().find(f => f.type === 'queued')).toEqual({
      type: 'queued',
      content: 'later',
      assistantMessageId: 'evt_q',
    });
    streamer.onApplicationShutdown();
  });

  it('游标低于流头(中间条目已被裁剪)→ resync,随后从头回放', async () => {
    // 先让另一条流占掉序号 1,使 job_1 的流头晚于客户端游标 '1-0'
    const { streamer, stream, socket, attach } = setup({
      active: running,
      since: { jobId: 'job_1', seq: '1-0' },
    });
    await stream.append('job_other', [ev({ type: 'start' })]);
    await stream.append('job_1', [ev({ type: 'text_chunk', content: 'full' })]);
    attach();
    await until(() => socket.frames().some(f => f.type === 'run_events'));

    const types = socket.frames().map(f => f.type);
    expect(types.indexOf('resync')).toBeGreaterThan(types.indexOf('job'));
    expect(types.indexOf('resync')).toBeLessThan(types.indexOf('run_events'));
    expect(socket.frames().find(f => f.type === 'resync')).toMatchObject({
      reason: 'stream trimmed below cursor',
    });
    streamer.onApplicationShutdown();
  });
});
