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
import { CHAT_WINDOW, FakeUpstream } from '../helpers/fake-upstream';
import { readSse } from '../helpers/sse';
import { Role } from '@/shared/types/entities';
import type { LlmMessage } from '@/shared/types/entities';
import type {
  CompactPayload,
  ResourcePayload,
  ToolResultPayload,
} from '@/shared/types/conversation-event';
import { estimateTokens } from '@/server/utils/estimateTokens';
import { contextBudget } from '@/server/shared/context/budget';
import { ConversationRepository } from '@/server/modules/conversation/infrastructure/persistence/conversation.repository';
import { ConversationEventRepository } from '@/server/modules/conversation/infrastructure/persistence/conversation-event.repository';
import { JobRepository } from '@/server/modules/conversation/infrastructure/persistence/job.repository';

// 上下文机制(真 PG + Redis + 假上游):写入时限流——工具产出超限即全文落盘、日志里只留桩;
// 跨轮压缩——视图越过阈值追加一条 summary 行,模型看到的变小、历史不受影响;压缩中取消不落行。
dotenv.config({ path: path.join(process.cwd(), '.env.development') });

type Frame = Record<string, unknown>;
type StreamEvent = {
  type: string;
  output?: { stdout: string };
  scope?: string;
  beforeTokens?: number;
  afterTokens?: number;
};
const runEvents = (frames: Frame[]) =>
  frames.flatMap(f =>
    f.type === 'run_events'
      ? ((f as { events: StreamEvent[] }).events ?? [])
      : [],
  );
const untilFinal = (frames: Frame[]) =>
  runEvents(frames).some(e =>
    ['final', 'error', 'cancelled', 'interrupted'].includes(e.type),
  );

const envelope = (tool: string, input: Record<string, unknown>) =>
  `<tool_call>\n  <tool>${tool}</tool>\n  <input>\n${Object.entries(input)
    .map(([k, v]) => `    <${k}>${String(v)}</${k}>`)
    .join('\n')}\n  </input>\n</tool_call>`;

const PHRASE =
  'the quick brown fox jumps over the lazy dog while the prefix cache stays warm ';

/** 一条至少 tokens 个 token 的提问,句首带唯一标记(按实际估算值累加,不按单句外推)。 */
function askText(tokens: number, tag: string): string {
  let text = `${tag}: `;
  while (estimateTokens([{ role: Role.USER, content: text }]) < tokens) {
    text += PHRASE.repeat(10);
  }
  return text;
}

async function waitFor(cond: () => boolean, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('condition not met within timeout');
}

let app: Express;
let nestApp: Awaited<
  ReturnType<typeof import('@/server/index').createServer>
>['nestApp'];
let server: Server;
let baseUrl: string;
let fake: FakeUpstream;
let configFile: string;
let jobRepo: JobRepository;
let conversationRepo: ConversationRepository;
let eventRepo: ConversationEventRepository;
let sharedCookie = '';

// 小窗口模型:阈值 24000、保留窗口 7500、单次压缩预算 22500。
const SMALL_WINDOW = 30_000;

beforeAll(async () => {
  fake = new FakeUpstream();
  await fake.start();
  configFile = path.join(tmpdir(), `langvis-providers-${process.pid}.json`);
  await fs.writeFile(
    configFile,
    JSON.stringify(
      fake.providersConfig({ smallModel: { contextSize: SMALL_WINDOW } }),
    ),
  );
  process.env.LANGVIS_PROVIDERS_CONFIG = configFile;

  const { createServer } = await import('@/server/index');
  const booted = await createServer();
  app = booted.app;
  nestApp = booted.nestApp;
  jobRepo = nestApp.get(JobRepository, { strict: false });
  conversationRepo = nestApp.get(ConversationRepository, { strict: false });
  eventRepo = nestApp.get(ConversationEventRepository, { strict: false });
  await new Promise<void>(resolve => (server = app.listen(0, () => resolve())));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const email = `context-${randomUUID()}@langvis.test`;
  const password = 'context-e2e-pass-123';
  const res = await request(app)
    .post('/api/auth/sign-up/email')
    .set('content-type', 'application/json')
    .send({ email, password, name: 'context-e2e' });
  expect(res.status).toBe(200);
  const setCookie = res.headers['set-cookie'];
  sharedCookie = (Array.isArray(setCookie) ? setCookie : [setCookie!])
    .map(c => c.split(';')[0])
    .join('; ');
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

/** 每个用例一条新会话(用户共用)。 */
async function newConversation(config: Record<string, unknown>) {
  const created = await request(app)
    .post('/api/conversation')
    .set('content-type', 'application/json')
    .set('cookie', sharedCookie)
    .send({ name: 'context-e2e', config });
  expect(created.status).toBe(201);
  return created.body.id as string;
}

async function start(conversationId: string, content: string) {
  const res = await request(app)
    .post(`/api/chat/start/${conversationId}`)
    .set('content-type', 'application/json')
    .set('cookie', sharedCookie)
    .send({ conversationId, role: 'user', content });
  expect(res.status).toBe(201);
  return res.body as { messageId: string; jobId: string };
}

async function waitJobDone(conversationId: string, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await request(app)
      .get(`/api/chat/session/${conversationId}`)
      .set('cookie', sharedCookie);
    if (res.body.job === null) return;
    await new Promise(r => setTimeout(r, 150));
  }
  throw new Error('job did not finish within timeout');
}

const messages = async (conversationId: string) =>
  (
    await request(app)
      .get(`/api/conversation/${conversationId}/messages`)
      .set('cookie', sharedCookie)
  ).body as Array<{ role: string; content: string; status?: string }>;

const sse = (conversationId: string, query = '', abortMs = 30_000) =>
  readSse(
    `${baseUrl}/api/chat/activate/${conversationId}${query}`,
    sharedCookie,
    { shouldStop: untilFinal, abortMs },
  );

const logOf = (conversationId: string) =>
  eventRepo.findByConversationId(conversationId);
const workDirOf = async (conversationId: string) =>
  (await conversationRepo.findById(conversationId))!.workspacePath!;

describe('上下文 —— 写入时限流', () => {
  it('工具产出超上限 → 全文落盘、日志里只留桩;流上的 tool_result 与气泡不受影响', async () => {
    const conversationId = await newConversation({
      model: { modelId: 'fake:chat' },
      approval: { mode: 'yolo' },
    });
    const before = fake.requests.length;
    fake.turns.push(
      { chunks: [envelope('bash', { command: 'seq 1 6000' })] },
      {},
    );

    const started = await start(conversationId, 'count for me');
    const { frames } = await sse(conversationId);
    await waitJobDone(conversationId);

    // 流(前端看到的真相):工具结果带全文
    const events = runEvents(frames);
    const result = events.find(e => e.type === 'tool_result')!;
    expect(result.output!.stdout.length).toBeGreaterThan(28_000);
    expect(events.at(-1)!.type).toBe('final');

    // 日志:落盘工件是一段桩(预览 + 路径),不是全文
    const rows = await logOf(conversationId);
    const toolRow = rows.find(r => r.type === 'tool_result')!;
    expect((toolRow.payload as ToolResultPayload).tool).toBe('bash');
    const observation = (toolRow.payload as ToolResultPayload).observation;
    // 桩 = 头部预览(随窗口推导)+ 落盘指引;与全文(2.8 万字符)不在一个量级
    expect(observation.length).toBeLessThan(
      contextBudget(CHAT_WINDOW).stubPreviewChars + 1000,
    );
    expect(observation).toContain(
      '[offloaded to file .langvis/offload/bash-seq__fc_',
    );
    const archivePath = /\.langvis\/offload\/[^\s\]]+/.exec(observation)![0];
    const workDir = await workDirOf(conversationId);
    const archived = await fs.readFile(path.join(workDir, archivePath), 'utf8');
    expect(archived.length).toBeGreaterThan(28_000);
    expect(archived).toContain('6000');

    // 模型第二步看到的正是这段桩;全文不在任何一条消息里
    const [firstCall, secondCall] = fake.requests.slice(before);
    expect(
      secondCall!.messages.some(m => m.content.includes(archivePath)),
    ).toBe(true);
    expect(secondCall!.messages.some(m => m.content.includes('5999'))).toBe(
      false,
    );
    // 同一作业的两步之间开头只追加;会话环境始终垫在末尾
    const head = (call: typeof firstCall) => call!.messages.slice(0, -1);
    expect(head(secondCall).slice(0, head(firstCall).length)).toEqual(
      head(firstCall),
    );
    expect(secondCall!.messages.at(-1)).toEqual(firstCall!.messages.at(-1));
    expect(firstCall!.messages.at(-1)!.content).toMatch(/^<session-context>/);

    expect((await jobRepo.findById(started.jobId))!.status).toBe('completed');
    expect(
      (await messages(conversationId)).map(b => [b.role, b.content]),
    ).toEqual([
      ['user', 'count for me'],
      ['assistant', 'ok'],
    ]);
  }, 60_000);
});

describe('上下文 —— 跨轮压缩', () => {
  const THRESHOLD = SMALL_WINDOW * 0.8;
  const PROBE = 'probe: list three primes';
  let conversationId = '';
  let requestBase = 0;
  let fillerTokens = 0;
  let cancelAsk = '';
  let fillers: string[] = [];

  beforeAll(async () => {
    conversationId = await newConversation({
      model: { modelId: 'fake:small' },
    });
  });

  // system 前缀与末尾的会话环境占多少只有跑起来才知道:先用一条探针提问量出来,
  // 再让四条同尺寸提问把阈下余量填到八成出头——下一条同尺寸提问即越线。
  it('阈下:常规累计,不压缩;跨轮开头只追加,会话环境始终在末尾', async () => {
    requestBase = fake.requests.length;
    await start(conversationId, PROBE);
    await waitJobDone(conversationId);
    const step = fake.requests[requestBase]!.messages;
    const probeAt = step.findIndex(m => m.content === PROBE);
    const fixed = estimateTokens([
      ...step.slice(0, probeAt),
      ...step.slice(probeAt + 1),
    ] as LlmMessage[]);
    fillerTokens = Math.floor((THRESHOLD - fixed) * 0.21);
    fillers = Array.from({ length: 4 }, (_, i) =>
      askText(fillerTokens, `ask${i + 1}`),
    );
    for (const ask of fillers) {
      await start(conversationId, ask);
      await waitJobDone(conversationId);
    }
    const turns = fake.requests.slice(requestBase);
    expect(turns.every(r => r.stream)).toBe(true);
    // 跨轮同理:上一轮的请求(去掉末尾的环境块)是下一轮请求的前缀——前缀缓存对得上
    for (let i = 1; i < turns.length; i++) {
      const prev = turns[i - 1]!.messages;
      expect(turns[i]!.messages.slice(0, prev.length - 1)).toEqual(
        prev.slice(0, -1),
      );
      expect(turns[i]!.messages.at(-1)).toEqual(prev.at(-1));
    }
    expect((await logOf(conversationId)).some(r => r.type === 'compact')).toBe(
      false,
    );
  }, 180_000);

  it('压缩途中取消 → 作业 cancelled,不落 summary 行', async () => {
    fake.contents.push({ holdMs: 8000 });
    cancelAsk = askText(fillerTokens, 'ask5');
    const started = await start(conversationId, cancelAsk);
    // 快照请求已到上游(压缩进行中)再取消
    await waitFor(() => fake.requests.slice(requestBase).some(r => !r.stream));

    const cancel = await request(app)
      .post(`/api/chat/cancel/${conversationId}`)
      .set('cookie', sharedCookie)
      .send({});
    expect(cancel.status).toBe(201);
    await waitJobDone(conversationId);

    expect((await jobRepo.findById(started.jobId))!.status).toBe('cancelled');
    expect((await logOf(conversationId)).some(r => r.type === 'compact')).toBe(
      false,
    );
  }, 60_000);

  it('越过阈值 → 一条 summary 行:模型看到摘要 + 近轮,流上先报 context_compacted,历史不变', async () => {
    const requestFrom = fake.requests.length;
    const started = await start(conversationId, 'what did I ask first?');
    await waitJobDone(conversationId);

    // 保留窗口留下最近一轮(被取消的那轮);被覆盖的 = 探针 + 四条填充提问
    const covered = [PROBE, ...fillers];

    // 一次快照调用(非流式)+ 一次 ReAct 调用;快照的输入正是被覆盖的部分
    const requests = fake.requests.slice(requestFrom);
    expect(requests.map(r => r.stream)).toEqual([false, true]);
    const snapshotInput = requests[0]!.messages[0]!.content;
    expect(snapshotInput).toContain('structured state snapshot');
    for (const ask of covered) {
      expect(snapshotInput).toContain(ask.slice(0, 200));
    }
    expect(snapshotInput).not.toContain(cancelAsk.slice(0, 200));

    // 模型这一步看到的:前缀 → summary(提问原文逐字保留,超长截首尾)→ 保留的近轮 → 新提问
    const view = requests[1]!.messages;
    const summaryIndex = view.findIndex(m =>
      m.content.startsWith('[compacted history'),
    );
    expect(summaryIndex).toBeGreaterThan(0);
    const summary = view[summaryIndex]!.content;
    for (const ask of covered) {
      expect(summary).toContain(ask.slice(0, 200));
    }
    expect(summary).toContain('…(truncated)…');
    expect(summary).toContain('SNAPSHOT');
    expect(view.slice(summaryIndex + 1, -1).map(m => m.content)).toEqual([
      cancelAsk,
      'what did I ask first?',
    ]);
    // 会话环境仍在最末:压缩改写的是它之前的开头
    expect(view.at(-1)!.content).toMatch(/^<session-context>/);

    // 流:终态前先报压缩(前 → 后 token 数)
    const { frames } = await sse(
      conversationId,
      `?sinceJob=${started.jobId}&sinceSeq=0`,
    );
    const events = runEvents(frames);
    expect(events[0]!.type).toBe('start');
    expect(events[1]).toMatchObject({
      type: 'context_compacted',
      scope: 'conversation',
    });
    expect(events[1]!.beforeTokens!).toBeGreaterThan(THRESHOLD);
    expect(events[1]!.afterTokens!).toBeLessThan(THRESHOLD);
    expect(events.at(-1)!.type).toBe('final');

    // 日志:summary 行只追加;cut 落在保留的第一轮的提问行上;归档在 workDir 下可回查
    const rows = await logOf(conversationId);
    const summaryRow = rows.find(r => r.type === 'compact')!;
    const { cut, archivePath, content } = summaryRow.payload as CompactPayload;
    expect(content).toBe(summary);
    const cutRow = rows.find(r => r.seq === cut)!;
    expect(cutRow).toMatchObject({
      type: 'user_input',
      payload: { content: cancelAsk },
    });
    const archived = await fs.readFile(
      path.join(await workDirOf(conversationId), archivePath!),
      'utf8',
    );
    for (const ask of covered) {
      expect(archived).toContain(ask.slice(0, 200));
    }
    expect(archived).not.toContain(cancelAsk.slice(0, 200));

    // 历史(气泡)不受影响:七轮提问原文俱在
    const bubbles = await messages(conversationId);
    expect(bubbles.map(b => b.role)).toEqual(
      Array.from({ length: 7 }, () => ['user', 'assistant']).flat(),
    );
    expect(bubbles.filter(b => b.role === 'user').map(b => b.content)).toEqual([
      ...covered,
      cancelAsk,
      'what did I ask first?',
    ]);
    expect(bubbles.at(-1)).toMatchObject({ role: 'assistant', content: 'ok' });
  }, 60_000);
});

describe('上下文 —— 已加载资源', () => {
  it('load → 日志只记句柄;正文按句柄现取,轮次变老之后仍在视图里', async () => {
    const conversationId = await newConversation({
      model: { modelId: 'fake:chat' },
    });
    const before = fake.requests.length;
    fake.turns.push({ chunks: [envelope('load', { skill: 'translate' })] }, {});

    await start(conversationId, 'translate this');
    await waitJobDone(conversationId);

    // 日志:加载记录只记句柄,不存正文
    const record = (await logOf(conversationId)).find(
      r => r.type === 'resource',
    )!;
    expect((record.payload as ResourcePayload).handle).toBe('skill:translate');

    // 加载后的下一步:模型看到的是技能正文
    const [, afterLoad] = fake.requests.slice(before);
    expect(
      afterLoad!.messages.some(m =>
        m.content.startsWith('Loaded skill:translate\n\n## 角色'),
      ),
    ).toBe(true);

    // 再聊两轮,加载那一轮已经退出最近两轮:正文仍在视图里(保留区)
    for (const ask of ['second', 'third']) {
      await start(conversationId, ask);
      await waitJobDone(conversationId);
    }
    const latest = fake.requests.at(-1)!;
    expect(
      latest.messages.some(m =>
        m.content.startsWith('Loaded skill:translate\n\n## 角色'),
      ),
    ).toBe(true);
    // 气泡不受加载记录影响
    expect((await messages(conversationId)).map(b => b.role)).toEqual([
      'user',
      'assistant',
      'user',
      'assistant',
      'user',
      'assistant',
    ]);
  }, 120_000);
});
