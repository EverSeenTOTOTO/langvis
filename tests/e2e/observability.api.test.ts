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
import { FakeUpstream } from '../helpers/fake-upstream';

// 可观测性读接口(真 PG + Redis + 假上游):记录、链路、聚合、日志、健康;归属与开关。
dotenv.config({ path: path.join(process.cwd(), '.env.development') });

let app: Express;
let nestApp: Awaited<
  ReturnType<typeof import('@/server/index').createServer>
>['nestApp'];
let server: Server;
let fake: FakeUpstream;
let configFile: string;

async function signUp(): Promise<string> {
  const email = `obs-${randomUUID()}@langvis.test`;
  const password = 'obs-e2e-pass-12345';
  const res = await request(app)
    .post('/api/auth/sign-up/email')
    .set('content-type', 'application/json')
    .send({ email, password, name: 'obs-e2e' });
  expect(res.status).toBe(200);
  const setCookie = res.headers['set-cookie'];
  return (Array.isArray(setCookie) ? setCookie : [setCookie!])
    .map(c => c.split(';')[0])
    .join('; ');
}

async function newConversation(cookie: string): Promise<string> {
  const created = await request(app)
    .post('/api/conversation')
    .set('content-type', 'application/json')
    .set('cookie', cookie)
    .send({ name: 'obs-e2e', config: { model: { modelId: 'fake:chat' } } });
  expect(created.status).toBe(201);
  return created.body.id as string;
}

async function runOnce(cookie: string, conversationId: string) {
  const started = await request(app)
    .post(`/api/chat/start/${conversationId}`)
    .set('content-type', 'application/json')
    .set('cookie', cookie)
    .send({ conversationId, role: 'user', content: 'hello' });
  expect(started.status).toBe(201);
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const session = await request(app)
      .get(`/api/chat/session/${conversationId}`)
      .set('cookie', cookie);
    if (session.body.job === null) break;
    await new Promise(r => setTimeout(r, 150));
  }
  return started.body as { jobId: string; messageId: string };
}

const api = (cookie: string) => {
  const get = (url: string) =>
    request(app).get(`/api/observability${url}`).set('cookie', cookie);
  return { get };
};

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
  await new Promise<void>(resolve => (server = app.listen(0, () => resolve())));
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

describe('可观测性读接口 —— 全链路', () => {
  it('一轮对话后：运行记录完整、链路可按轮次列出、聚合可答、健康有实例', async () => {
    const cookie = await signUp();
    const conversationId = await newConversation(cookie);
    const { jobId, messageId } = await runOnce(cookie, conversationId);
    // 终态刷写先于作业终态，但列表查询与刷写之间仍给一拍。
    await new Promise(r => setTimeout(r, 300));

    const list = await api(cookie).get(
      `/runs?conversationId=${conversationId}`,
    );
    expect(list.status).toBe(200);
    const run = list.body.runs.find((r: { id: string }) => r.id === jobId);
    expect(run).toMatchObject({
      id: jobId,
      conversationId,
      status: 'completed',
      modelId: 'fake:chat',
      source: 'web',
      incomplete: false,
    });
    expect(run.traceId).toMatch(/^req_/);
    expect(run.usage.source).toBe('estimate');
    expect(run.steps).toBeGreaterThanOrEqual(1);
    expect(run.queueWaitMs).toBeGreaterThanOrEqual(0);

    const detail = await api(cookie).get(`/runs/${jobId}`);
    expect(detail.status).toBe(200);
    expect(detail.body.steps.length).toBe(run.steps);
    for (const step of detail.body.steps) {
      const sum =
        step.projectMs +
        step.chatTtftMs +
        step.chatStreamMs +
        step.parseMs +
        step.guardMs +
        step.toolsMs +
        step.persistMs +
        step.pushMs +
        step.otherMs;
      expect(sum).toBe(step.totalMs);
      expect(step.otherMs).toBeGreaterThanOrEqual(0);
    }
    expect(detail.body.modelCalls.length).toBeGreaterThanOrEqual(1);
    expect(detail.body.modelCalls[0]).toMatchObject({
      kind: 'chat',
      modelId: 'fake:chat',
      status: 'ok',
    });
    expect(
      detail.body.toolCalls.map((t: { name: string }) => t.name),
    ).toContain('response_user');

    const traces = await api(cookie).get(`/traces?turnId=${messageId}`);
    expect(traces.status).toBe(200);
    expect(traces.body.traces.length).toBeGreaterThanOrEqual(1);
    const startTrace = traces.body.traces.find((t: { route: string }) =>
      t.route.includes('/start/'),
    );
    expect(startTrace).toMatchObject({ jobId, mode: 'http' });

    const one = await api(cookie).get(`/traces/${startTrace.traceId}`);
    expect(one.status).toBe(200);
    expect(one.body.job.id).toBe(jobId);
    expect(one.body.runs.map((r: { id: string }) => r.id)).toContain(jobId);

    const phases = await api(cookie).get(
      `/stats?metric=stepPhases&groupBy=model&conversationId=${conversationId}`,
    );
    expect(phases.status).toBe(200);
    expect(phases.body.rows[0]).toMatchObject({ model: 'fake:chat' });
    expect(phases.body.rows[0].total.p50).toBeGreaterThanOrEqual(0);

    const tools = await api(cookie).get(
      `/stats?metric=toolFailures&groupBy=tool&conversationId=${conversationId}`,
    );
    expect(tools.status).toBe(200);
    expect(tools.body.rows[0]).toMatchObject({
      tool: 'response_user',
      failures: 0,
      failure_rate: 0,
    });

    const outcomes = await api(cookie).get(
      `/stats?metric=outcomes&groupBy=status&conversationId=${conversationId}`,
    );
    expect(outcomes.body.rows[0]).toMatchObject({
      status: 'completed',
      runs: 1,
      share: 1,
    });

    const bad = await api(cookie).get(
      `/stats?metric=queueWait&groupBy=tool&conversationId=${conversationId}`,
    );
    expect(bad.status).toBe(400);

    const logs = await api(cookie).get(`/logs?traceId=${run.traceId}`);
    expect(logs.status).toBe(200);
    expect(logs.body).toHaveProperty('entries');
    expect(logs.body).toHaveProperty('truncated', false);

    const health = await api(cookie).get('/health');
    expect(health.status).toBe(200);
    expect(health.body.observability.enabled).toBe(true);
    expect(health.body.instances.length).toBe(1);
    expect(health.body.instances[0].observability.recordsLost).toBe(0);
    expect(health.body.last24h.terminal.completed).toBeGreaterThanOrEqual(1);
  }, 90_000);

  it('归属：别人的运行与链路一律 404，日志回空', async () => {
    const owner = await signUp();
    const conversationId = await newConversation(owner);
    const { jobId } = await runOnce(owner, conversationId);
    const stranger = await signUp();
    expect((await api(stranger).get(`/runs/${jobId}`)).status).toBe(404);
    const traces = await api(owner).get(`/traces?turnId=x`);
    expect(traces.status).toBe(200);
    const list = await api(stranger).get(
      `/runs?conversationId=${conversationId}`,
    );
    expect(list.body.total).toBe(0);
    const logs = await api(stranger).get(`/logs?traceId=req_doesnotexist`);
    expect(logs.status).toBe(200);
    expect(logs.body.entries).toEqual([]);
  }, 60_000);

  it('开关：关掉后新运行没有记录，已有的照常可读；开回来又有了', async () => {
    const cookie = await signUp();
    const conversationId = await newConversation(cookie);
    await runOnce(cookie, conversationId);
    const before = await api(cookie).get(
      `/runs?conversationId=${conversationId}`,
    );
    expect(before.body.total).toBe(1);

    const off = await request(app)
      .put('/api/settings')
      .set('content-type', 'application/json')
      .set('cookie', cookie)
      .send({ observabilityEnabled: false });
    expect(off.status).toBe(200);
    expect(off.body.observabilityEnabled).toBe(false);

    await runOnce(cookie, conversationId);
    await new Promise(r => setTimeout(r, 300));
    const after = await api(cookie).get(
      `/runs?conversationId=${conversationId}`,
    );
    expect(after.body.total).toBe(1);
    expect((await api(cookie).get('/health')).body.observability.enabled).toBe(
      false,
    );

    await request(app)
      .put('/api/settings')
      .set('content-type', 'application/json')
      .set('cookie', cookie)
      .send({ observabilityEnabled: true });
    await runOnce(cookie, conversationId);
    await new Promise(r => setTimeout(r, 300));
    expect(
      (await api(cookie).get(`/runs?conversationId=${conversationId}`)).body
        .total,
    ).toBe(2);
  }, 90_000);
});
