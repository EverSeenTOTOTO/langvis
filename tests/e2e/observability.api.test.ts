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
import { Role } from '@/shared/types/entities';
import { estimateTokens } from '@/server/utils/estimateTokens';

// 可观测性读接口(真 PG + Redis + 假上游):记录、链路、聚合、日志、健康;归属与开关;
// 失败节点必有日志、子运行挂父、服务商用量与回退、压缩计入、回退删记录。
dotenv.config({ path: path.join(process.cwd(), '.env.development') });

// 日志落到临时目录:日志管道(单行 JSON、凭据不落、按追踪标识查条目)在这里走真的文件。
let logDir: string;
process.env.LANGVIS_LOG_DIR = logDir = await fs.mkdtemp(
  path.join(tmpdir(), 'langvis-obs-logs-'),
);

let app: Express;
let nestApp: Awaited<
  ReturnType<typeof import('@/server/index').createServer>
>['nestApp'];
let server: Server;
let fake: FakeUpstream;
let configFile: string;

const envelope = (tool: string, input: Record<string, unknown>) =>
  `<tool_call>\n  <tool>${tool}</tool>\n  <input>\n${Object.entries(input)
    .map(([k, v]) => `    <${k}>${String(v)}</${k}>`)
    .join('\n')}\n  </input>\n</tool_call>`;

/** 一条至少 tokens 个 token 的提问(压缩用例靠它把视图顶过阈值)。 */
function askText(tokens: number, tag: string): string {
  const phrase =
    'the quick brown fox jumps over the lazy dog while the prefix cache stays warm ';
  let text = `${tag}: `;
  while (estimateTokens([{ role: Role.USER, content: text }]) < tokens) {
    text += phrase.repeat(10);
  }
  return text;
}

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

async function newConversation(
  cookie: string,
  modelId = 'fake:chat',
): Promise<string> {
  const created = await request(app)
    .post('/api/conversation')
    .set('content-type', 'application/json')
    .set('cookie', cookie)
    .send({ name: 'obs-e2e', config: { model: { modelId } } });
  expect(created.status).toBe(201);
  return created.body.id as string;
}

async function waitJobDone(cookie: string, conversationId: string) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const session = await request(app)
      .get(`/api/chat/session/${conversationId}`)
      .set('cookie', cookie);
    if (session.body.job === null) return;
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error('job did not finish within timeout');
}

async function start(
  cookie: string,
  conversationId: string,
  content = 'hello',
) {
  const started = await request(app)
    .post(`/api/chat/start/${conversationId}`)
    .set('content-type', 'application/json')
    .set('cookie', cookie)
    .send({ conversationId, role: 'user', content });
  expect(started.status).toBe(201);
  return started.body as { jobId: string; messageId: string };
}

async function runOnce(
  cookie: string,
  conversationId: string,
  content = 'hello',
) {
  const started = await start(cookie, conversationId, content);
  await waitJobDone(cookie, conversationId);
  return started;
}

const api = (cookie: string) => {
  const get = (url: string) =>
    request(app).get(`/api/observability${url}`).set('cookie', cookie);
  return { get };
};

const runsOf = async (cookie: string, conversationId: string) =>
  (await api(cookie).get(`/runs?conversationId=${conversationId}`)).body
    .runs as Array<Record<string, any>>;

/** 等到会话下的运行记录满足条件(子运行要等父真的派生了才有行)。 */
async function waitRuns(
  cookie: string,
  conversationId: string,
  predicate: (runs: Array<Record<string, any>>) => boolean,
) {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const runs = await runsOf(cookie, conversationId);
    if (predicate(runs)) return runs;
    if (Date.now() > deadline)
      throw new Error('runs never satisfied predicate');
    await new Promise(r => setTimeout(r, 150));
  }
}

/** 临时日志目录里的全部行:每行都该是单行 JSON,且不含凭据。 */
async function logLines(): Promise<string[]> {
  const files = (await fs.readdir(logDir)).filter(f => f.endsWith('.log'));
  const lines: string[] = [];
  for (const file of files) {
    lines.push(
      ...(await fs.readFile(path.join(logDir, file), 'utf8')).split('\n'),
    );
  }
  return lines.filter(l => l.trim());
}

beforeAll(async () => {
  fake = new FakeUpstream();
  await fake.start();
  configFile = path.join(tmpdir(), `langvis-providers-${process.pid}.json`);
  // 小窗口模型给压缩用例:阈值 24000,两条大提问就越过。
  await fs.writeFile(
    configFile,
    JSON.stringify(
      fake.providersConfig({ smallModel: { contextSize: 30_000 } }),
    ),
  );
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
  await fs.rm(logDir, { recursive: true, force: true });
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
    // 本实例在快照里(上一个测试进程的快照 TTL 30s 内可能还没过期,不数总数)
    expect(
      health.body.instances.some((i: { instanceId: string }) =>
        i.instanceId.endsWith(`:${process.pid}`),
      ),
    ).toBe(true);
    const mine = health.body.instances.find((i: { instanceId: string }) =>
      i.instanceId.endsWith(`:${process.pid}`),
    );
    expect(mine.observability).toMatchObject({
      recordsLost: 0,
      flushTimeouts: 0,
    });
    // 采样每 10 秒一次:刷写耗时可能还没采到(空),采到就是非负数
    expect(
      mine.observability.lastFlushMs === null ||
        mine.observability.lastFlushMs >= 0,
    ).toBe(true);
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

  it('失败节点必有日志:工具失败的条目按 callId 对上记录;日志文件是单行 JSON、凭据不落', async () => {
    const cookie = await signUp();
    const conversationId = await newConversation(cookie);
    // 模型先去读一个不存在的文件(执行失败),看到错误后再回答。
    fake.turns.push(
      { chunks: [envelope('read_file', { path: 'no-such-file.txt' })] },
      {},
    );
    const { jobId } = await runOnce(cookie, conversationId);
    await new Promise(r => setTimeout(r, 300));

    const detail = await api(cookie).get(`/runs/${jobId}`);
    const failed = detail.body.toolCalls.find(
      (t: { status: string }) => t.status === 'failed',
    );
    expect(failed).toMatchObject({
      name: 'read_file',
      failureCategory: 'execution',
      status: 'failed',
      error: 'File not found: no-such-file.txt',
    });

    // 日志条目:失败节点的那一条按 callId 与记录对上,带堆栈,落在同一追踪标识下
    const traceId = detail.body.run.traceId as string;
    const logs = await api(cookie).get(
      `/logs?traceId=${traceId}&runId=${jobId}&level=error`,
    );
    expect(logs.status).toBe(200);
    const toolLine = logs.body.entries.find(
      (e: { meta: { callId?: string } }) => e.meta.callId === failed.id,
    );
    expect(toolLine).toMatchObject({
      level: 'error',
      runId: jobId,
      traceId,
      message: 'Tool call failed: File not found: no-such-file.txt',
    });
    expect(toolLine.meta).toMatchObject({
      scope: 'tool',
      tool: 'read_file',
      category: 'execution',
    });
    expect(toolLine.meta).not.toHaveProperty('backfill');
    expect(toolLine.meta.error.stack).toEqual(expect.any(String));
    expect(toolLine.meta.error.stack.split('\n').length).toBeLessThanOrEqual(
      21,
    );

    // 同一追踪标识下还有访问日志(请求 → 作业 → 运行 串在一条链上)
    const trace = await api(cookie).get(`/logs?traceId=${traceId}`);
    expect(
      trace.body.entries.map((e: { message: string }) => e.message),
    ).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^-> POST \/api\/chat\/start\//),
      ]),
    );

    // 文件本身:每行都是 JSON、带时间与级别;会话 cookie 不在任何一行里
    const lines = await logLines();
    expect(lines.length).toBeGreaterThan(10);
    for (const line of lines) {
      const parsed = JSON.parse(line);
      expect(parsed).toHaveProperty('timestamp');
      expect(parsed).toHaveProperty('level');
      expect(parsed).toHaveProperty('message');
    }
    const sessionToken = cookie.split(';')[0]!.split('=')[1]!;
    expect(lines.some(l => l.includes(sessionToken))).toBe(false);
    expect(lines.some(l => /"(cookie|authorization)":/.test(l))).toBe(false);
  }, 90_000);

  it('子运行挂父:父被用户取消,子运行的取消来源是 parent;删根作业连带删记录', async () => {
    const cookie = await signUp();
    const conversationId = await newConversation(cookie);
    // 父派生一个子 agent;子的模型调用挂住,父等它——此时取消作业。
    fake.turns.push(
      {
        chunks: [
          envelope('call_subagents', {
            children: JSON.stringify([{ brief: 'ctx', query: 'do the thing' }]),
          }),
        ],
      },
      { holdMs: 60_000 },
    );
    const { jobId, messageId } = await start(cookie, conversationId);
    const running = await waitRuns(
      cookie,
      conversationId,
      runs => runs.length === 2 && runs.every(r => r.status === 'running'),
    );
    const child = running.find(r => r.id !== jobId)!;
    expect(child).toMatchObject({
      parentRunId: jobId,
      rootJobId: jobId,
      jobId: null,
      traceId: running.find(r => r.id === jobId)!.traceId,
    });

    expect(
      (
        await request(app)
          .post(`/api/chat/cancel/${conversationId}`)
          .set('content-type', 'application/json')
          .set('cookie', cookie)
          .send({})
      ).status,
    ).toBe(201);
    await waitJobDone(cookie, conversationId);
    await new Promise(r => setTimeout(r, 300));

    const after = await runsOf(cookie, conversationId);
    expect(after.find(r => r.id === jobId)).toMatchObject({
      status: 'cancelled',
      cancelSource: 'user',
    });
    expect(after.find(r => r.id === child.id)).toMatchObject({
      status: 'cancelled',
      cancelSource: 'parent',
    });
    const parentDetail = await api(cookie).get(`/runs/${jobId}`);
    expect(parentDetail.body.children.map((c: { id: string }) => c.id)).toEqual(
      [child.id],
    );

    const outcomes = await api(cookie).get(
      `/stats?metric=outcomes&groupBy=status&conversationId=${conversationId}`,
    );
    const cancelledRow = outcomes.body.rows.find(
      (r: { status: string }) => r.status === 'cancelled',
    );
    expect(cancelledRow.runs).toBe(2);

    // 回退删掉这一轮:父子两条记录一起没
    expect(
      (
        await request(app)
          .post(`/api/conversation/${conversationId}/rewind/${messageId}`)
          .set('cookie', cookie)
      ).status,
    ).toBe(201);
    expect((await runsOf(cookie, conversationId)).length).toBe(0);
    expect((await api(cookie).get(`/runs/${jobId}`)).status).toBe(404);
  }, 90_000);

  it('服务商用量:回报了就按回报计;服务商不认 stream_options 时去掉它重发、退回估算', async () => {
    const cookie = await signUp();
    const conversationId = await newConversation(cookie);
    fake.reportUsage = {
      promptTokens: 1234,
      completionTokens: 56,
      cachedTokens: 100,
    };
    const requestFrom = fake.requests.length;
    const first = await runOnce(cookie, conversationId);

    expect(fake.requests[requestFrom]!.streamOptions).toBe(true);
    const detail = await api(cookie).get(`/runs/${first.jobId}`);
    expect(detail.body.run.usage).toMatchObject({
      source: 'provider',
      promptTokens: 1234,
      completionTokens: 56,
      cachedTokens: 100,
    });
    expect(detail.body.modelCalls[0]).toMatchObject({
      kind: 'chat',
      status: 'ok',
      promptTokens: 1234,
      cachedTokens: 100,
    });
    expect((await api(cookie).get(`/runs/${first.jobId}`)).status).toBe(200);

    // 服务商改成不认 stream_options:首次 400 → 自动回退(不再带它),用量只剩估算;之后不再带它
    fake.reportUsage = null;
    fake.rejectStreamOptions = true;
    const second = await runOnce(cookie, conversationId);
    const sent = fake.requests.slice(requestFrom + 1).map(r => r.streamOptions);
    expect(sent[0]).toBe(true);
    expect(sent[1]).toBe(false);
    const fallback = await api(cookie).get(`/runs/${second.jobId}`);
    expect(fallback.body.run.usage.source).toBe('estimate');
    expect(fallback.body.modelCalls[0]).toMatchObject({
      status: 'ok',
      promptTokens: null,
    });
    expect(
      (
        await api(cookie).get(`/logs?traceId=${fallback.body.run.traceId}`)
      ).body.entries.some((e: { message: string }) =>
        /stream_options rejected/.test(e.message),
      ),
    ).toBe(true);
    const third = await runOnce(cookie, conversationId);
    expect(fake.requests.at(-1)!.streamOptions).toBe(false);
    expect(
      (await api(cookie).get(`/runs/${third.jobId}`)).body.run.usage.source,
    ).toBe('estimate');
    fake.rejectStreamOptions = false;
  }, 120_000);

  it('压缩计入:越过阈值那一轮有压缩行,连到压缩那次模型调用', async () => {
    const cookie = await signUp();
    const conversationId = await newConversation(cookie, 'fake:small');
    await runOnce(cookie, conversationId, askText(12_000, 'first'));
    const { jobId } = await runOnce(
      cookie,
      conversationId,
      askText(20_000, 'second'),
    );
    await new Promise(r => setTimeout(r, 300));

    const detail = await api(cookie).get(`/runs/${jobId}`);
    expect(detail.body.compactions.length).toBeGreaterThanOrEqual(1);
    const compaction = detail.body.compactions[0];
    expect(compaction.beforeTokens).toBeGreaterThan(compaction.afterTokens);
    const call = detail.body.modelCalls.find(
      (c: { id: string }) => c.id === compaction.modelCallId,
    );
    expect(call).toMatchObject({ kind: 'compaction', status: 'ok' });
    expect(
      detail.body.modelCalls.map((c: { kind: string }) => c.kind),
    ).toContain('chat');
    // 压缩那次调用也在运行的用量里(估算口径)
    expect(detail.body.run.usage.source).not.toBe('none');
  }, 90_000);
});
