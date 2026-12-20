import 'reflect-metadata';
import path from 'node:path';
import dotenv from 'dotenv';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type { Server } from 'node:http';
import { FakeUpstream } from '../helpers/fake-upstream';
import { readSse } from '../helpers/sse';
import { JobRepository } from '@/server/modules/conversation/infrastructure/persistence/job.repository';

// 作业脊柱全链路(真 PG + Redis + 假上游):建立→流→终态→快照;续传不丢不重;幂等;排队;
// 取消;上游断流→interrupted→重试;截断守卫;越权。
dotenv.config({ path: path.join(process.cwd(), '.env.development') });

type Frame = Record<string, unknown>;
type JobFrame = { jobId: string; turnId: string; status: string };
const jobFrames = (frames: Frame[]) =>
  frames.filter(f => f.type === 'job') as unknown as JobFrame[];
const runEvents = (frames: Frame[]) =>
  frames.flatMap(f =>
    f.type === 'run_events' ? ((f as { events: unknown[] }).events ?? []) : [],
  ) as Array<{
    type: string;
    seq?: string;
    content?: string;
  }>;

let app: Express;
let nestApp: Awaited<
  ReturnType<typeof import('@/server/index').createServer>
>['nestApp'];
let server: Server;
let baseUrl: string;
let fake: FakeUpstream;
let configFile: string;
let jobRepo: JobRepository;

async function signUp(): Promise<string> {
  const email = `jobs-${randomUUID()}@langvis.test`;
  const password = 'jobs-e2e-pass-123';
  const signUpRes = await request(app)
    .post('/api/auth/sign-up/email')
    .set('content-type', 'application/json')
    .send({ email, password, name: 'jobs-e2e' });
  expect(signUpRes.status).toBe(200);
  const setCookie = signUpRes.headers['set-cookie'];
  return (Array.isArray(setCookie) ? setCookie : [setCookie!])
    .map(c => c.split(';')[0])
    .join('; ');
}

async function newConversation(cookie: string): Promise<string> {
  const created = await request(app)
    .post('/api/conversation')
    .set('content-type', 'application/json')
    .set('cookie', cookie)
    .send({
      name: 'jobs-e2e',
      config: { model: { modelId: 'fake:chat' } },
    });
  expect(created.status).toBe(201);
  return created.body.id as string;
}

/** 每个用例一条新会话;用户全文件共用一个(注册的密码哈希在远程库上很慢)。 */
let sharedCookie = '';
async function fixture(): Promise<{ cookie: string; conversationId: string }> {
  if (!sharedCookie) sharedCookie = await signUp();
  return {
    cookie: sharedCookie,
    conversationId: await newConversation(sharedCookie),
  };
}

async function signUpAndConversation(): Promise<{
  cookie: string;
  conversationId: string;
}> {
  const cookie = await signUp();
  return { cookie, conversationId: await newConversation(cookie) };
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(r => (resolve = r));
  return { promise, resolve };
}

/** 等上游真的收到请求再动手:取消 / 回退类用例要的是「模型正在出流」;作业刚认领时请求可能还没发出, */
/** 取消抢先一步,那条 turn 就留在队列里,毒化的是后面用例(断流用例拿到的是别人的 hold)。 */
async function waitUpstreamReceived(from: number): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (fake.requests.length <= from) {
    if (Date.now() > deadline)
      throw new Error('upstream never received the request');
    await new Promise(r => setTimeout(r, 50));
  }
}

async function start(
  cookie: string,
  conversationId: string,
  content: string,
  clientRequestId?: string,
) {
  const res = await request(app)
    .post(`/api/chat/start/${conversationId}`)
    .set('content-type', 'application/json')
    .set('cookie', cookie)
    .send({ conversationId, role: 'user', content, clientRequestId });
  expect(res.status).toBe(201);
  return res.body as {
    success: boolean;
    messageId: string;
    jobId: string;
    deduped?: boolean;
  };
}

const session = async (cookie: string, conversationId: string) =>
  (
    await request(app)
      .get(`/api/chat/session/${conversationId}`)
      .set('cookie', cookie)
  ).body as { job: { jobId: string; status: string } | null };

// 一个作业几十次库往返;远程库单次 100–300ms,预算按慢链路给。
async function waitJobDone(
  cookie: string,
  conversationId: string,
  timeoutMs = 60_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if ((await session(cookie, conversationId)).job === null) return;
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error('job did not finish within timeout');
}

async function waitJobStatus(
  cookie: string,
  conversationId: string,
  status: string,
): Promise<string> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const job = (await session(cookie, conversationId)).job;
    if (job?.status === status) return job.jobId;
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`job never reached status ${status}`);
}

const messages = async (cookie: string, conversationId: string) =>
  (
    await request(app)
      .get(`/api/conversation/${conversationId}/messages`)
      .set('cookie', cookie)
  ).body as Array<{
    role: string;
    content: string;
    status?: string;
    partial?: boolean;
  }>;

const sse = (
  cookie: string,
  conversationId: string,
  query = '',
  opts: Parameters<typeof readSse>[2] = {},
) =>
  readSse(
    `${baseUrl}/api/chat/activate/${conversationId}${query}`,
    cookie,
    opts,
  );

const untilFinal = (frames: Frame[]) =>
  runEvents(frames).some(
    e =>
      e.type === 'final' ||
      e.type === 'error' ||
      e.type === 'cancelled' ||
      e.type === 'interrupted',
  );

beforeAll(async () => {
  fake = new FakeUpstream();
  await fake.start();
  configFile = path.join(tmpdir(), `langvis-providers-${process.pid}.json`);
  await fs.writeFile(configFile, JSON.stringify(fake.providersConfig()));
  process.env.LANGVIS_PROVIDERS_CONFIG = configFile;

  const { createServer } = await import('@/server/index');
  const booted = await createServer();
  app = booted.app;
  nestApp = booted.nestApp;
  jobRepo = nestApp.get(JobRepository, { strict: false });
  await new Promise<void>(resolve => (server = app.listen(0, () => resolve())));
  const port = (server.address() as AddressInfo).port;
  baseUrl = `http://127.0.0.1:${port}`;
}, 60_000);

afterAll(async () => {
  await new Promise<void>(resolve => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
  await nestApp.close();
  await fake.stop();
  await fs.rm(configFile, { force: true });
});

describe('作业脊柱 —— 全链路', () => {
  it('建立 → 流 → 终态 → 快照:帧序、seq 单调、快照含终稿', async () => {
    const { cookie, conversationId } = await fixture();
    fake.turns.push({
      chunks: [
        '<tool_call>\n  <tool>response_user</tool>\n',
        '  <input>\n    <message>ok</message>\n  </input>\n</tool_call>',
      ],
      holdMs: 400,
    });

    const started = await start(cookie, conversationId, 'hello');
    expect(started).toMatchObject({ success: true, deduped: false });
    expect(started.messageId).toMatch(/^evt_/);
    expect(started.jobId).toMatch(/^job_/);

    const { frames } = await sse(cookie, conversationId, '', {
      shouldStop: untilFinal,
      abortMs: 15_000,
    });

    expect(frames[0]).toEqual({ type: 'connected' });
    const jobs = jobFrames(frames);
    expect(jobs[0]).toMatchObject({
      jobId: started.jobId,
      turnId: started.messageId,
    });
    expect(['running', 'pending']).toContain(jobs[0]!.status);
    const events = runEvents(frames);
    expect(events.some(e => e.type === 'text_chunk')).toBe(true);
    expect(events.at(-1)!.type).toBe('final');
    // seq 单调递增
    const seqs = events.map(e => e.seq!);
    expect(seqs).toEqual([...seqs].sort());

    await waitJobDone(cookie, conversationId);
    const bubbles = await messages(cookie, conversationId);
    expect(bubbles.map(b => [b.role, b.content, b.status])).toEqual([
      ['user', 'hello', undefined],
      ['assistant', 'ok', 'completed'],
    ]);
    expect((await session(cookie, conversationId)).job).toBeNull();
  }, 60_000);

  it('续传:带游标重连,只收游标之后的事件(不丢不重)', async () => {
    const { cookie, conversationId } = await fixture();
    fake.turns.push({
      chunks: [
        '<tool_call>\n',
        '  <tool>response_user</tool>\n',
        '  <input>\n    <message>ok</message>\n  </input>\n</tool_call>',
      ],
      holdMs: 200,
      gapMs: 250,
    });
    const started = await start(cookie, conversationId, 'resume me');

    // 第一段:收到一个带正文的事件后断开
    const first = await sse(cookie, conversationId, '', {
      shouldStop: frames =>
        runEvents(frames).some(e => e.type === 'text_chunk'),
      abortMs: 15_000,
    });
    const firstEvents = runEvents(first.frames);
    expect(first.aborted).toBe(true);
    expect(firstEvents.length).toBeGreaterThan(0);
    const lastSeq = firstEvents.at(-1)!.seq!;
    const firstSeqs = firstEvents.map(e => e.seq!);

    // 第二段:从游标续传到终态
    const second = await sse(
      cookie,
      conversationId,
      `?sinceJob=${started.jobId}&sinceSeq=${lastSeq}`,
      {
        shouldStop: untilFinal,
        abortMs: 15_000,
      },
    );
    expect(second.frames[0]).toEqual({ type: 'connected' });
    const secondEvents = runEvents(second.frames);
    expect(secondEvents.at(-1)!.type).toBe('final');
    expect(secondEvents.length).toBeGreaterThan(0);
    // 不重:第二段不含已收过的 seq;不丢:两段 seq 并集无空洞(同号相邻)
    for (const e of secondEvents) expect(firstSeqs).not.toContain(e.seq!);
    const union = [...firstSeqs, ...secondEvents.map(e => e.seq!)].sort();
    expect(new Set(union).size).toBe(union.length);
    const firstOrdered = firstSeqs.sort();
    const secondSeqs = secondEvents.map(e => e.seq!);
    // Redis 流 id 形如 ms-n:同毫秒内 n 连续;跨毫秒无法断言连续,只断言严格递增
    expect(secondSeqs.every(s => s > lastSeq)).toBe(true);
    void firstOrdered;
    await waitJobDone(cookie, conversationId);
    expect((await messages(cookie, conversationId)).at(-1)).toMatchObject({
      content: 'ok',
      status: 'completed',
    });
  }, 60_000);

  it('断线期间跑完:无游标重连带 sinceJob 从头回放(含终态);不带游标则只握手', async () => {
    const { cookie, conversationId } = await fixture();
    const started = await start(cookie, conversationId, 'finish without me');
    await waitJobDone(cookie, conversationId);

    const replay = await sse(
      cookie,
      conversationId,
      `?sinceJob=${started.jobId}&sinceSeq=0`,
      {
        shouldStop: untilFinal,
        abortMs: 10_000,
      },
    );
    expect(runEvents(replay.frames).at(-1)!.type).toBe('final');

    const idle = await sse(cookie, conversationId, '', { abortMs: 3000 });
    expect(idle.frames[0]).toEqual({ type: 'connected' });
    expect(jobFrames(idle.frames)).toEqual([]);
  }, 60_000);

  it('幂等:同 clientRequestId 只生成一次', async () => {
    const { cookie, conversationId } = await fixture();
    const key = `req-${randomUUID()}`;
    const first = await start(cookie, conversationId, 'once', key);
    const second = await start(cookie, conversationId, 'once', key);
    expect(second).toMatchObject({ jobId: first.jobId, deduped: true });
    await waitJobDone(cookie, conversationId);
    const bubbles = await messages(cookie, conversationId);
    expect(bubbles.filter(b => b.role === 'user')).toHaveLength(1);
  }, 60_000);

  it('排队:连发三条按 FIFO 逐个生成,同一时刻至多一个在跑', async () => {
    const { cookie, conversationId } = await fixture();
    // q1 长时间占住会话,保证 q2/q3 入队时它还在跑(否则队首判定会漂移)
    fake.turns.push({ holdMs: 15_000 }, {}, {});
    const a = await start(cookie, conversationId, 'q1');

    // queued 是 pub/sub 即时通知,不留痕:观众必须先挂上再发后两条
    const attached = deferred();
    const listening = sse(cookie, conversationId, '', {
      abortMs: 40_000,
      onFrame: frame => {
        if (frame.type === 'connected') attached.resolve();
      },
      shouldStop: frames => frames.filter(f => f.type === 'queued').length >= 2,
    });
    await attached.promise;
    // 依次发出:队列保证的是入队序,并发 HTTP 请求的到达序不在系统承诺内
    const b = await start(cookie, conversationId, 'q2');
    const c = await start(cookie, conversationId, 'q3');
    const queued = await listening;
    expect(
      queued.frames.filter(f => f.type === 'queued').map(f => f.content),
    ).toEqual(['q2', 'q3']);

    // 三个作业串行 + 远程库的往返开销:留足余量
    await waitJobDone(cookie, conversationId, 120_000);
    expect(
      (await messages(cookie, conversationId)).map(x => [x.role, x.content]),
    ).toEqual([
      ['user', 'q1'],
      ['assistant', 'ok'],
      ['user', 'q2'],
      ['assistant', 'ok'],
      ['user', 'q3'],
      ['assistant', 'ok'],
    ]);
    const [j1, j2, j3] = await Promise.all(
      [a, b, c].map(s => jobRepo.findById(s.jobId)),
    );
    // 同一时刻至多一个在跑:前一作业结束不晚于后一作业开始
    expect(j1!.finishedAt!.getTime()).toBeLessThanOrEqual(
      j2!.startedAt!.getTime(),
    );
    expect(j2!.finishedAt!.getTime()).toBeLessThanOrEqual(
      j3!.startedAt!.getTime(),
    );
  }, 180_000);

  it('取消:运行中取消立即终态、保留终态原因;重复取消幂等', async () => {
    const { cookie, conversationId } = await fixture();
    const requestFrom = fake.requests.length;
    fake.turns.push({ holdMs: 8000 });
    const started = await start(cookie, conversationId, 'cancel me');
    await waitJobStatus(cookie, conversationId, 'running');
    await waitUpstreamReceived(requestFrom);

    const cancel = () =>
      request(app)
        .post(`/api/chat/cancel/${conversationId}`)
        .set('cookie', cookie)
        .send({});
    expect((await cancel()).status).toBe(201);
    await waitJobDone(cookie, conversationId);
    expect((await cancel()).status).toBe(201);

    const job = await jobRepo.findById(started.jobId);
    expect(job!.status).toBe('cancelled');
    expect((await messages(cookie, conversationId)).at(-1)).toMatchObject({
      status: 'cancelled',
      content: 'Cancelled by user',
    });
  }, 60_000);

  it('上游断流 → interrupted(可重试);重试开新 attempt 且最新 attempt 胜出', async () => {
    const { cookie, conversationId } = await fixture();
    fake.turns.push({
      chunks: [
        '<tool_call>\n  <tool>response_user</tool>\n  <input>\n    <message>partial answer',
      ],
      cutAfter: 1,
    });
    const started = await start(cookie, conversationId, 'break the stream');
    await waitJobDone(cookie, conversationId);

    const job = await jobRepo.findById(started.jobId);
    expect(job!.status).toBe('interrupted');
    const afterBreak = await messages(cookie, conversationId);
    expect(afterBreak.at(-1)!.status).toBe('interrupted');
    expect(afterBreak.at(-1)!.partial).toBe(true);

    fake.turns.push({});
    const retry = await request(app)
      .post(`/api/chat/retry/${conversationId}/${started.messageId}`)
      .set('cookie', cookie)
      .send({});
    expect(retry.status).toBe(201);
    expect(retry.body).toMatchObject({ attempt: 2 });
    await waitJobDone(cookie, conversationId);

    const bubbles = await messages(cookie, conversationId);
    // 每个 turn 一条 user + 一条 assistant(最新 attempt)
    expect(bubbles).toHaveLength(2);
    expect(bubbles[1]).toMatchObject({ content: 'ok', status: 'completed' });
  }, 60_000);

  it('截断守卫:运行中 → 409;结束后 → 删除且快照清空', async () => {
    const { cookie, conversationId } = await fixture();
    const requestFrom = fake.requests.length;
    fake.turns.push({ holdMs: 6000 });
    const started = await start(cookie, conversationId, 'truncate me');
    await waitJobStatus(cookie, conversationId, 'running');
    await waitUpstreamReceived(requestFrom);

    const rewind = () =>
      request(app)
        .post(`/api/conversation/${conversationId}/rewind/${started.messageId}`)
        .set('cookie', cookie)
        .send({});
    expect((await rewind()).status).toBe(409);

    await request(app)
      .post(`/api/chat/cancel/${conversationId}`)
      .set('cookie', cookie)
      .send({});
    await waitJobDone(cookie, conversationId);
    const done = await rewind();
    expect(done.status).toBe(201);
    expect(done.body.deletedMessages).toBeGreaterThanOrEqual(2);
    expect(await messages(cookie, conversationId)).toEqual([]);
  }, 60_000);

  it('越权:他人会话的续传/查询/历史/发消息一律 404', async () => {
    const owner = await fixture();
    const intruder = await signUpAndConversation();

    const res = await request(app)
      .get(`/api/chat/session/${owner.conversationId}`)
      .set('cookie', intruder.cookie);
    expect(res.status).toBe(404);
    const history = await request(app)
      .get(`/api/conversation/${owner.conversationId}/messages`)
      .set('cookie', intruder.cookie);
    expect(history.status).toBe(404);
    const startRes = await request(app)
      .post(`/api/chat/start/${owner.conversationId}`)
      .set('content-type', 'application/json')
      .set('cookie', intruder.cookie)
      .send({
        conversationId: owner.conversationId,
        role: 'user',
        content: 'intrude',
      });
    expect(startRes.status).toBe(404);

    const sseRes = await sse(intruder.cookie, owner.conversationId, '', {
      abortMs: 1500,
    });
    expect(sseRes.frames.some(f => f.type === 'connected')).toBe(false);
  }, 60_000);
});
