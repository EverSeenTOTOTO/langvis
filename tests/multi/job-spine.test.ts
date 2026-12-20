import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FakeUpstream } from '../helpers/fake-upstream';
import { readSse } from '../helpers/sse';
import {
  spawnServer,
  stopServer,
  waitHealthy,
  type ServerChild,
} from '../helpers/server-child';

// 作业脊柱多实例(7.1 / 7.3):两个真实 server 子进程共享 PG+Redis,上游为进程内假上游。
// 持有者跑作业,另一实例能挂流/取消;持有者被 kill -9 后幸存实例的看门狗收敛为 interrupted(半截保留、可重试)。

type Frame = Record<string, unknown>;
type RunEvent = { type: string; content?: string; seq?: string };
type ActiveJob = {
  jobId: string;
  turnId: string;
  status: string;
  attempt: number;
  owner: string | null;
};
type Bubble = {
  role: string;
  content: string;
  status?: string;
  partial?: boolean;
};

const TERMINAL = new Set(['final', 'cancelled', 'error', 'interrupted']);
const runEvents = (frames: Frame[]) =>
  frames.flatMap(f =>
    f.type === 'run_events' ? ((f as { events: RunEvent[] }).events ?? []) : [],
  );
const isTerminal = (e: RunEvent) => TERMINAL.has(e.type);
const hasTextChunk = (frame: Frame) =>
  runEvents([frame]).some(e => e.type === 'text_chunk');

const instances: ServerChild[] = [];
let fake: FakeUpstream;
let configFile: string;
let cookie = '';
let conversationId = '';

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const isAlive = (inst: ServerChild) =>
  inst.child.exitCode === null && inst.child.signalCode === null;
const alive = (): ServerChild[] => instances.filter(isAlive);
const byOwner = (owner: string | null) =>
  owner === null
    ? undefined
    : instances.find(i => owner === `${hostname()}:${i.child.pid}`);
const otherThan = (inst: ServerChild | undefined) =>
  alive().find(i => i !== inst);

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => (resolve = r));
  return { promise, resolve };
}

async function api<T = unknown>(
  inst: ServerChild,
  method: string,
  endpoint: string,
  opts: { body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: T }> {
  const res = await fetch(`${inst.base}${endpoint}`, {
    method,
    headers: {
      'content-type': 'application/json',
      cookie,
      ...opts.headers,
    },
    body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
  });
  const text = await res.text();
  return { status: res.status, body: (text ? JSON.parse(text) : null) as T };
}

const start = (
  inst: ServerChild,
  content: string,
  headers?: Record<string, string>,
) =>
  api<{ messageId: string; jobId: string }>(
    inst,
    'POST',
    `/api/chat/start/${conversationId}`,
    { body: { conversationId, role: 'user', content }, headers },
  );
const session = () =>
  api<{ job: ActiveJob | null }>(
    alive()[0]!,
    'GET',
    `/api/chat/session/${conversationId}`,
  );
const messages = () =>
  api<Bubble[]>(
    alive()[0]!,
    'GET',
    `/api/conversation/${conversationId}/messages`,
  );

async function waitActive(
  predicate: (job: ActiveJob) => boolean,
  timeoutMs = 20_000,
): Promise<ActiveJob> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const job = (await session()).body.job;
    if (job && predicate(job)) return job;
    if (Date.now() > deadline)
      throw new Error('active job never satisfied predicate');
    await sleep(150);
  }
}

async function waitIdle(timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if ((await session()).body.job === null) return;
    if (Date.now() > deadline) throw new Error('job never finished');
    await sleep(150);
  }
}

/** 在指定实例上挂流直到终态;attached 在收到 job 帧(观众已挂上)时放行。 */
function attach(
  inst: ServerChild,
  abortMs: number,
  onFrame?: (frame: Frame) => void,
) {
  const attached = deferred();
  const result = readSse(
    `${inst.base}/api/chat/activate/${conversationId}`,
    cookie,
    {
      abortMs,
      onFrame: frame => {
        if (frame.type === 'job') attached.resolve();
        onFrame?.(frame);
      },
      shouldStop: frames => runEvents(frames).some(isTerminal),
    },
  );
  return { result, attached: attached.promise };
}

beforeAll(async () => {
  fake = new FakeUpstream();
  await fake.start();
  configFile = path.join(tmpdir(), `langvis-providers-${process.pid}.json`);
  await fs.writeFile(configFile, JSON.stringify(fake.providersConfig()));

  // 串行拉起:两实例同时跑启动迁移会互撞。
  const a = await spawnServer(
    'A',
    3900 + Math.floor(Math.random() * 2000),
    configFile,
  );
  instances.push(a);
  await waitHealthy(a);
  const b = await spawnServer(
    'B',
    3900 + Math.floor(Math.random() * 2000),
    configFile,
  );
  instances.push(b);
  await waitHealthy(b);

  const email = `multi-${randomUUID()}@langvis.test`;
  const password = 'multi-e2e-pass-123';
  const signUp = await fetch(`${a.base}/api/auth/sign-up/email`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password, name: 'multi-e2e' }),
  });
  expect(signUp.status).toBe(200);
  cookie = signUp.headers
    .getSetCookie()
    .map(c => c.split(';')[0])
    .join('; ');

  const created = await api<{ id: string }>(a, 'POST', '/api/conversation', {
    body: { name: 'multi', config: { model: { modelId: 'fake:chat' } } },
  });
  expect(created.status).toBe(201);
  conversationId = created.body.id;
}, 180_000);

afterAll(async () => {
  for (const inst of instances) await stopServer(inst);
  if (configFile) await fs.rm(configFile, { force: true });
  await fake?.stop();
});

describe('作业脊柱 —— 多实例', () => {
  it('跨实例控制:非持有实例挂流能看到增量,并能在其上取消运行中的作业', async () => {
    fake.turns.push({ holdMs: 60_000 });
    expect((await start(instances[0]!, 'cancel across instances')).status).toBe(
      201,
    );
    const job = await waitActive(j => j.status === 'running');
    const owner = byOwner(job.owner);
    const viewer = otherThan(owner);
    expect(owner).toBeDefined();
    expect(viewer).toBeDefined();

    const stream = attach(viewer!, 30_000);
    await stream.attached;
    expect(
      (
        await api(viewer!, 'POST', `/api/chat/cancel/${conversationId}`, {
          body: {},
        })
      ).status,
    ).toBe(201);

    const { frames } = await stream.result;
    expect(frames.some(f => f.type === 'job' && f.jobId === job.jobId)).toBe(
      true,
    );
    expect(runEvents(frames).at(-1)!.type).toBe('cancelled');

    await waitIdle();
    expect((await messages()).body.at(-1)).toMatchObject({
      status: 'cancelled',
    });
    // 运行记录跟着收敛:用户取消 → cancelled / user
    const record = await api<{ run: Record<string, unknown> }>(
      viewer!,
      'GET',
      `/api/observability/runs/${job.jobId}`,
    );
    expect(record.body.run).toMatchObject({
      status: 'cancelled',
      cancelSource: 'user',
      incomplete: false,
    });
  }, 60_000);

  it('7.3+7.1 跨实例挂流;持有者 kill -9 → 幸存实例看门狗收敛 interrupted,半截保留,重试可用', async () => {
    // 首片带出 <message> 正文后长时间不再出片:作业停在"已产出半截文本"的运行态。
    fake.turns.push({
      chunks: [
        '<tool_call>\n  <tool>response_user</tool>\n  <input>\n    <message>streaming across instances',
        '\n  </input>\n</tool_call>',
      ],
      gapMs: 60_000,
    });
    const started = await start(instances[0]!, 'survive me', {
      'x-request-id': 'req_multi_origin',
    });
    expect(started.status).toBe(201);
    const job = await waitActive(j => j.status === 'running');
    const owner = byOwner(job.owner);
    expect(owner).toBeDefined();
    const viewer = otherThan(owner);
    expect(viewer).toBeDefined();
    // 两个实例都在健康快照里(采样经 Redis 汇总)
    const health = await api<{ instances: unknown[] }>(
      viewer!,
      'GET',
      '/api/observability/health',
    );
    expect(health.body.instances).toHaveLength(2);

    const firstText = deferred();
    const stream = attach(viewer!, 60_000, frame => {
      if (hasTextChunk(frame)) firstText.resolve();
    });
    // 非持有实例的观众收到了持有者产出的增量 = 流在共享存储里,不依附执行实例。
    await firstText.promise;

    owner!.child.kill('SIGKILL');
    await owner!.exit;

    const { frames } = await stream.result;
    const events = runEvents(frames);
    expect(
      events.some(
        e =>
          e.type === 'text_chunk' && e.content === 'streaming across instances',
      ),
    ).toBe(true);
    expect(events.at(-1)!.type).toBe('interrupted');

    // 收敛已落库:无活跃作业,快照保留中断位置。
    await waitIdle();
    expect(alive()).toEqual([viewer]);
    const beforeRetry = (await messages()).body;
    expect(beforeRetry.at(-1)).toMatchObject({
      role: 'assistant',
      content: 'streaming across instances',
      status: 'interrupted',
      partial: true,
    });
    // 幸存实例的看门狗收尾了死掉实例留下的 running 记录:中断、看门狗、不完整,追踪标识还是创建它的那次请求
    const dead = await api<{ run: Record<string, unknown> }>(
      viewer!,
      'GET',
      `/api/observability/runs/${started.body.jobId}`,
    );
    expect(dead.body.run).toMatchObject({
      status: 'interrupted',
      cancelSource: 'watchdog',
      incomplete: true,
      traceId: 'req_multi_origin',
    });

    fake.turns.push({});
    const retry = await api<{ attempt: number }>(
      viewer!,
      'POST',
      `/api/chat/retry/${conversationId}/${started.body.messageId}`,
      { body: {}, headers: { 'x-request-id': 'req_multi_retry' } },
    );
    expect(retry.status).toBe(201);
    expect(retry.body.attempt).toBe(2);
    await waitIdle();
    // 最新 attempt 胜出:重试替换掉中断的气泡,不新增
    const bubbles = (await messages()).body;
    expect(bubbles).toHaveLength(beforeRetry.length);
    expect(bubbles.at(-1)).toMatchObject({
      content: 'ok',
      status: 'completed',
    });
    // 跨实例接链:重试是新请求、新作业、新运行,记录挂在重试请求的追踪标识下;两次请求同属一轮
    const traces = await api<{ traces: Array<Record<string, unknown>> }>(
      viewer!,
      'GET',
      `/api/observability/traces?turnId=${started.body.messageId}`,
    );
    expect(traces.body.traces.map(t => t.traceId)).toEqual(
      expect.arrayContaining(['req_multi_origin', 'req_multi_retry']),
    );
    const retryTrace = await api<{
      job: { id: string };
      runs: Array<{ id: string }>;
    }>(viewer!, 'GET', '/api/observability/traces/req_multi_retry');
    expect(retryTrace.body.job.id).not.toBe(started.body.jobId);
    expect(retryTrace.body.runs.map(r => r.id)).toContain(
      retryTrace.body.job.id,
    );
    const retried = await api<{ run: Record<string, unknown> }>(
      viewer!,
      'GET',
      `/api/observability/runs/${retryTrace.body.job.id}`,
    );
    expect(retried.body.run).toMatchObject({
      status: 'completed',
      traceId: 'req_multi_retry',
      incomplete: false,
    });
  }, 120_000);
});
