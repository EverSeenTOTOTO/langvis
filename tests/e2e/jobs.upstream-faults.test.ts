import 'reflect-metadata';
import path from 'node:path';
import dotenv from 'dotenv';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { FakeUpstream } from '../helpers/fake-upstream';
import { JobRepository } from '@/server/modules/conversation/infrastructure/persistence/job.repository';

// 上游故障注入(7.5 挂死 / 7.9 半截 JSON):作业收敛为 interrupted、服务进程不崩、后续照常工作。
// 超时调小(LLM_REQUEST_TIMEOUT_MS 须在加载 provider 前就位——故动态 import 服务端)。
process.env.LLM_REQUEST_TIMEOUT_MS = '600';
dotenv.config({ path: path.join(process.cwd(), '.env.development') });

let app: Express;
let nestApp: Awaited<
  ReturnType<typeof import('@/server/index').createServer>
>['nestApp'];
let fake: FakeUpstream;
let configFile: string;
let jobRepo: JobRepository;

let cookie = '';
let conversationId = '';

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
  await nestApp.close();
  await fake.stop();
  await fs.rm(configFile, { force: true });
});

describe('上游故障注入', () => {
  it('7.5 上游挂死 → 超时 → interrupted(errorCode=timeout);服务不崩', async () => {
    // 每次重试的请求同样挂住:首片前的超时重试全部耗尽后才判 timeout。
    fake.stall = true;
    let started!: { messageId: string; jobId: string };
    try {
      started = await start('stall forever');
      await waitJobDone(40_000);
    } finally {
      fake.stall = false;
    }

    const job = await jobRepo.findById(started.jobId);
    expect(job!.status).toBe('interrupted');
    expect(job!.errorCode).toBe('timeout');
    expect((await lastBubble()).status).toBe('interrupted');
    expect((await request(app).get('/api/health')).body.ok).toBe(true);
  }, 60_000);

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
