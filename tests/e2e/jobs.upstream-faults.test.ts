import 'reflect-metadata';
import path from 'node:path';
import dotenv from 'dotenv';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { FakeUpstream } from '../helpers/fake-upstream';
import { readSse } from '../helpers/sse';
import { JobRepository } from '@/server/modules/conversation/infrastructure/persistence/job.repository';

// 上游故障注入(7.5 挂死 / 7.9 半截 JSON / 首片前瞬时失败):作业收敛正确、服务进程不崩、后续照常工作。
// 超时调小(LLM_REQUEST_TIMEOUT_MS 须在加载 provider 前就位——故动态 import 服务端)。
process.env.LLM_REQUEST_TIMEOUT_MS = '600';
dotenv.config({ path: path.join(process.cwd(), '.env.development') });

type Frame = Record<string, unknown>;
type RunEvent = { type: string; attempt?: number; code?: string };
const runEvents = (frames: Frame[]) =>
  frames.flatMap(f =>
    f.type === 'run_events' ? ((f as { events: RunEvent[] }).events ?? []) : [],
  );
const isTerminal = (e: RunEvent) =>
  ['final', 'error', 'interrupted', 'cancelled'].includes(e.type);

let app: Express;
let nestApp: Awaited<
  ReturnType<typeof import('@/server/index').createServer>
>['nestApp'];
let server: Server;
let baseUrl: string;
let fake: FakeUpstream;
let configFile: string;
let jobRepo: JobRepository;

let cookie = '';
let conversationId = '';

const sse = (opts: Parameters<typeof readSse>[2] = {}) =>
  readSse(`${baseUrl}/api/chat/activate/${conversationId}`, cookie, opts);

async function start(content: string) {
  const res = await request(app)
    .post(`/api/chat/start/${conversationId}`)
    .set('content-type', 'application/json')
    .set('cookie', cookie)
    .send({ conversationId, role: 'user', content });
  expect(res.status).toBe(201);
  return res.body as { messageId: string; jobId: string };
}

async function waitJobDone(timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await request(app)
      .get(`/api/chat/session/${conversationId}`)
      .set('cookie', cookie);
    if (res.body.job === null) return;
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error('job did not finish within timeout');
}

const lastBubble = async () =>
  (
    await request(app)
      .get(`/api/conversation/${conversationId}/messages`)
      .set('cookie', cookie)
  ).body.at(-1) as { content: string; status: string; partial?: boolean };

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
  await new Promise<void>(resolve => {
    server = app.listen(0, () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const email = `faults-${randomUUID()}@langvis.test`;
  const password = 'faults-e2e-pass-123';
  await request(app)
    .post('/api/auth/sign-up/email')
    .set('content-type', 'application/json')
    .send({ email, password, name: 'faults-e2e' });
  const agent = request.agent(app);
  await agent
    .post('/api/auth/sign-in/email')
    .set('content-type', 'application/json')
    .send({ email, password });
  const raw = await agent
    .post('/api/auth/sign-in/email')
    .set('content-type', 'application/json')
    .send({ email, password });
  const setCookie = raw.headers['set-cookie'];
  cookie = (Array.isArray(setCookie) ? setCookie : [setCookie!])
    .map(c => c.split(';')[0])
    .join('; ');
  const created = await request(app)
    .post('/api/conversation')
    .set('content-type', 'application/json')
    .set('cookie', cookie)
    .send({ name: 'faults', config: { model: { modelId: 'fake:chat' } } });
  conversationId = created.body.id;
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

describe('上游故障注入', () => {
  it('7.5 上游挂死 → 请求超时 → interrupted(errorCode=timeout),且不重发;服务不崩', async () => {
    // 超时不是瞬时故障:等多久由 LLM_REQUEST_TIMEOUT_MS 一处决定,透明重试不在它上面叠乘。
    fake.stall = true;
    const requestsBefore = fake.requests.length;
    let started!: { messageId: string; jobId: string };
    try {
      started = await start('stall forever');
      await waitJobDone(20_000);
    } finally {
      fake.stall = false;
    }

    expect(fake.requests.length - requestsBefore).toBe(1);
    const job = await jobRepo.findById(started.jobId);
    expect(job!.status).toBe('interrupted');
    expect(job!.errorCode).toBe('timeout');
    expect((await lastBubble()).status).toBe('interrupted');
    expect((await request(app).get('/api/health')).body.ok).toBe(true);
  }, 30_000);

  it('首片前上游 5xx → 透明重试:每次重发沿流下发 upstream_retry,作业最终完成', async () => {
    fake.failNext = { times: 2, status: 503, headers: { 'retry-after': '0' } };
    const requestsBefore = fake.requests.length;
    const started = await start('flaky upstream');

    const { frames } = await sse({
      shouldStop: received => runEvents(received).some(isTerminal),
      abortMs: 20_000,
    });
    const events = runEvents(frames);
    const retries = events.filter(e => e.type === 'upstream_retry');
    expect(retries.map(e => [e.attempt, e.code])).toEqual([
      [1, 'server'],
      [2, 'server'],
    ]);
    // 重试信号不是偷偷发生的:先于任何正文到达观众
    const firstText = events.findIndex(e => e.type === 'text_chunk');
    expect(firstText).toBeGreaterThan(0);
    expect(events.indexOf(retries[0]!)).toBeLessThan(firstText);
    expect(events.at(-1)!.type).toBe('final');

    await waitJobDone(20_000);
    expect((await jobRepo.findById(started.jobId))!.status).toBe('completed');
    expect(fake.requests.length - requestsBefore).toBe(3);
    fake.failNext = null;
  }, 40_000);

  it('7.9 上游返回半截 JSON 后断开 → interrupted;进程存活,下一轮照常', async () => {
    fake.turns.push({
      chunks: [
        '<tool_call>\n  <tool>response_user</tool>\n  <input>\n    <message>half',
      ],
      cutMidJsonAfter: 1,
    });
    const started = await start('half json');
    await waitJobDone(20_000);
    const job = await jobRepo.findById(started.jobId);
    expect(job!.status).toBe('interrupted');
    expect((await lastBubble()).status).toBe('interrupted');

    // 恢复:正常轮次照常完成
    const next = await start('are you alive');
    await waitJobDone(20_000);
    expect((await jobRepo.findById(next.jobId))!.status).toBe('completed');
    expect((await lastBubble()).content).toBe('ok');
  }, 40_000);
});
