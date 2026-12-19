import 'reflect-metadata';
import path from 'node:path';
import dotenv from 'dotenv';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import { randomUUID } from 'node:crypto';
import { createServer } from '@/server/index';
import { JobRepository } from '@/server/modules/conversation/infrastructure/persistence/job.repository';
import { ConversationEventRepository } from '@/server/modules/conversation/infrastructure/persistence/conversation-event.repository';
import { DatabaseService } from '@/server/infrastructure/database/database.service';
import { JobScheduler } from '@/server/modules/job/application/job-scheduler';
import { JobWatchdog } from '@/server/modules/job/application/job-watchdog';
import { ConversationEntity } from '@/shared/entities/Conversation';
import type { Job } from '@/shared/types/job';

// 作业仓储契约打真库:状态机不可逆靠带守卫的 UPDATE 落实(认领/续租/终态/取消/看门狗)。
// 同进程起不了第二个实例,跨进程竞态由 tests/multi 覆盖。

dotenv.config({ path: path.join(process.cwd(), '.env.development') });

let app: Express;
let nestApp: Awaited<ReturnType<typeof createServer>>['nestApp'];
let jobs: JobRepository;
let events: ConversationEventRepository;
let db: DatabaseService;
let conversationId: string;

const newJobId = () => `job_${randomUUID().slice(0, 8)}`;
const newTurnId = () => `evt_${randomUUID().slice(0, 8)}`;
const lease = (ms: number) => new Date(Date.now() + ms);
// 每个 turn 至多一个活跃作业(idx_jobs_one_active_per_turn):夹具默认各给一个 turn,要共用得显式传
const makeJob = (overrides: Partial<Job> = {}): Job => ({
  id: newJobId(),
  conversationId,
  turnId: newTurnId(),
  payload: null,
  attempt: 1,
  status: 'pending',
  reason: null,
  owner: null,
  leaseExpiresAt: null,
  cancelRequested: false,
  clientRequestId: null,
  ttftMs: null,
  tokens: null,
  upstreamResponseId: null,
  errorCode: null,
  createdAt: new Date(),
  startedAt: null,
  finishedAt: null,
  ...overrides,
});

beforeAll(async () => {
  const booted = await createServer();
  app = booted.app;
  nestApp = booted.nestApp;
  jobs = nestApp.get(JobRepository, { strict: false });
  events = nestApp.get(ConversationEventRepository, { strict: false });
  db = nestApp.get(DatabaseService, { strict: false });
  // 本文件只验仓储契约:停掉同进程的调度器/看门狗,否则它们会认领、收敛这里插入的作业行。
  nestApp.get(JobScheduler, { strict: false }).stop();
  nestApp.get(JobWatchdog, { strict: false }).stop();

  const email = `jobs-${randomUUID()}@langvis.test`;
  const password = 'jobs-e2e-pass-123';
  await request(app)
    .post('/api/auth/sign-up/email')
    .set('content-type', 'application/json')
    .send({ email, password, name: 'jobs-e2e' });
  const agent = request.agent(app);
  const signIn = await agent
    .post('/api/auth/sign-in/email')
    .set('content-type', 'application/json')
    .send({ email, password });
  expect(signIn.status).toBe(200);
  const created = await agent
    .post('/api/conversation')
    .set('content-type', 'application/json')
    .send({ name: 'jobs-e2e', config: {} });
  expect(created.status).toBe(201);
  conversationId = created.body.id;
  await events.append(conversationId, [
    { type: 'user_input', payload: { content: 'hi', files: null } },
  ]);
});

afterAll(async () => {
  // 级联清理:会话 → 事件 → 作业
  if (conversationId) {
    await db.getRepository(ConversationEntity).delete(conversationId);
  }
  await nestApp.close();
});

describe('JobRepository —— 不可逆状态机(真库)', () => {
  it('health: DB 与 Redis 均就绪', async () => {
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true, db: true, redis: true });
  });

  it('claim: pending→running 仅一次成功;同会话第二个 pending 让位', async () => {
    const j1 = makeJob();
    await jobs.insert(j1);
    const claimed = await jobs.claim(j1.id, 'inst_a', lease(10_000));
    expect(claimed).toMatchObject({
      id: j1.id,
      status: 'running',
      owner: 'inst_a',
    });
    expect(claimed!.startedAt).toBeInstanceOf(Date);
    // 已被认领:再认领返回 null
    expect(await jobs.claim(j1.id, 'inst_b', lease(10_000))).toBeNull();

    const j2 = makeJob({ attempt: 2 });
    await jobs.insert(j2);
    // 同会话已有 running:让位
    expect(await jobs.claim(j2.id, 'inst_b', lease(10_000))).toBeNull();
    expect((await jobs.findById(j2.id))!.status).toBe('pending');
  });

  it('heartbeat 仅 owner 本人且仍 running 时生效;终态后一切写入被拒', async () => {
    const j1 = (await jobs.findActiveByConversation(conversationId)).find(
      j => j.owner === 'inst_a',
    )!;
    expect(await jobs.heartbeat(j1.id, 'inst_b', lease(10_000))).toBe(false);
    expect(await jobs.heartbeat(j1.id, 'inst_a', lease(20_000))).toBe(true);

    expect(
      await jobs.finish(j1.id, 'completed', {
        ttftMs: 120,
        tokens: { input: 10, output: 5 },
        upstreamResponseId: 'chatcmpl_x',
      }),
    ).toBe(true);
    expect(await jobs.heartbeat(j1.id, 'inst_a', lease(10_000))).toBe(false);
    // 不可逆:终态不能再迁移
    expect(await jobs.finish(j1.id, 'failed', { reason: 'late' })).toBe(false);

    const done = (await jobs.findById(j1.id))!;
    expect(done).toMatchObject({
      status: 'completed',
      ttftMs: 120,
      tokens: { input: 10, output: 5 },
      upstreamResponseId: 'chatcmpl_x',
      leaseExpiresAt: null,
    });
    expect(done.finishedAt).toBeInstanceOf(Date);
  });

  it('finish 守卫:终态仅自 running;pending 与已终态一律拒绝', async () => {
    const j3 = makeJob();
    await jobs.insert(j3);
    expect(await jobs.finish(j3.id, 'completed')).toBe(false);
    expect(await jobs.finish(j3.id, 'cancelled')).toBe(false);
    expect((await jobs.findById(j3.id))!.status).toBe('pending');

    expect(await jobs.claim(j3.id, 'inst_a', lease(10_000))).not.toBeNull();
    expect(
      await jobs.finish(j3.id, 'cancelled', { reason: 'user cancelled' }),
    ).toBe(true);
    expect(await jobs.finish(j3.id, 'cancelled')).toBe(false);
  });

  it('requestCancel: pending 立即转 cancelled,running 仅置标记', async () => {
    const j4 = makeJob();
    await jobs.insert(j4);
    expect(await jobs.claim(j4.id, 'inst_a', lease(10_000))).not.toBeNull();
    const j5 = makeJob();
    await jobs.insert(j5);

    const res = await jobs.requestCancel(conversationId, 'user cancelled');
    expect(res.cancelled.map(j => j.id)).toContain(j5.id);
    expect(res.running.map(j => j.id)).toContain(j4.id);

    expect((await jobs.findById(j5.id))!.status).toBe('cancelled');
    const flagged = (await jobs.findById(j4.id))!;
    expect(flagged).toMatchObject({
      status: 'running',
      cancelRequested: true,
      reason: 'user cancelled',
    });
    // 重复取消:已无非 pending;running 的标记幂等
    const again = await jobs.requestCancel(conversationId, 'user cancelled');
    expect(again.cancelled).toEqual([]);
    expect(
      await jobs.finish(j4.id, 'cancelled', { reason: 'user cancelled' }),
    ).toBe(true);
  });

  it('时间戳同一个时钟:startedAt/finishedAt 与事件 at 都不早于应用给的 createdAt', async () => {
    // 库默认 now() 是库时钟(会话 UTC):曾经 startedAt 比 createdAt 早整整 8 小时
    const j = makeJob();
    await jobs.insert(j);
    const claimed = (await jobs.claim(j.id, 'inst_clock', lease(10_000)))!;
    expect(claimed.startedAt!.getTime()).toBeGreaterThanOrEqual(
      j.createdAt.getTime(),
    );
    expect(await jobs.finish(j.id, 'completed')).toBe(true);
    const done = (await jobs.findById(j.id))!;
    expect(done.finishedAt!.getTime()).toBeGreaterThanOrEqual(
      claimed.startedAt!.getTime(),
    );
    const [row] = await events.append(conversationId, [
      { type: 'assistant_output', runId: j.id, payload: { content: 'x' } },
    ]);
    expect(row!.at.getTime()).toBeGreaterThanOrEqual(j.createdAt.getTime());
  });

  it('findRecentByConversation:从第 N 条最新提问所在行起取;不足 N 轮即全量', async () => {
    const appended = await events.append(
      conversationId,
      Array.from({ length: 60 }, (_, i) => ({
        type: 'user_input' as const,
        payload: { content: `q${i}`, files: null },
      })),
    );
    const recent = await events.findRecentByConversation(conversationId, 50);
    // 连同 beforeAll 的那条共 61 次提问:最近 50 轮从第 12 次提问(appended[10])所在行起
    expect(recent.filter(r => r.type === 'user_input')).toHaveLength(50);
    expect(recent[0]!.id).toBe(appended[10]!.id);
    expect(recent.every(r => r.seq >= appended[10]!.seq)).toBe(true);

    const all = await events.findRecentByConversation(conversationId, 1000);
    expect(all.filter(r => r.type === 'user_input')).toHaveLength(61);
  });

  it('同 turn 至多一个活跃作业:并发重试的后到者撞唯一索引', async () => {
    const first = makeJob();
    await jobs.insert(first);
    await expect(
      jobs.insert(makeJob({ turnId: first.turnId })),
    ).rejects.toMatchObject({
      code: '23505',
    });
    // 前一个终态之后,同 turn 的新 attempt 才能排队
    expect(await jobs.claim(first.id, 'inst_a', lease(10_000))).not.toBeNull();
    expect(await jobs.finish(first.id, 'interrupted')).toBe(true);
    await expect(
      jobs.insert(makeJob({ turnId: first.turnId, attempt: 2 })),
    ).resolves.toBeUndefined();
    // 收尾:别给后面的用例留排队作业
    await jobs.requestCancel(conversationId, 'cleanup');
  });

  it('看门狗:过期租约收敛——普通 interrupted,带取消标记的 cancelled', async () => {
    const j6 = makeJob();
    await jobs.insert(j6);
    const past = new Date(Date.now() - 2000);
    expect(await jobs.claim(j6.id, 'inst_a', past)).not.toBeNull();

    const reclaimed = await jobs.reclaimExpired(new Date(Date.now() - 500));
    const r6 = reclaimed.find(j => j.id === j6.id);
    expect(r6).toMatchObject({
      status: 'interrupted',
      reason: 'worker lease expired',
    });
    // 收敛后原 owner 续租失败——必须停手
    expect(await jobs.heartbeat(j6.id, 'inst_a', lease(10_000))).toBe(false);

    const j7 = makeJob();
    await jobs.insert(j7);
    expect(await jobs.claim(j7.id, 'inst_a', past)).not.toBeNull();
    await jobs.requestCancel(conversationId, 'user cancelled');
    const reclaimed2 = await jobs.reclaimExpired(new Date(Date.now() - 500));
    expect(reclaimed2.find(j => j.id === j7.id)).toMatchObject({
      status: 'cancelled',
      reason: 'user cancelled',
    });
  });

  it('deleteForRewind:删掉被删 turn 的作业行与尚未开始的排队作业,保留更早 turn 的行', async () => {
    const kept = makeJob();
    const removed = makeJob({ turnId: 'evt_removed' });
    const queued = makeJob();
    await Promise.all([
      jobs.insert(kept),
      jobs.insert(removed),
      jobs.insert(queued),
    ]);
    // kept 是更早 turn 的在跑作业(不在被删范围、也不是排队中)
    expect(await jobs.claim(kept.id, 'inst_a', lease(10_000))).not.toBeNull();

    expect(await jobs.deleteForRewind(conversationId, ['evt_removed'])).toBe(2);
    expect(await jobs.findById(kept.id)).not.toBeNull();
    expect(await jobs.findById(removed.id)).toBeNull();
    expect(await jobs.findById(queued.id)).toBeNull();
  });

  it('幂等键:同会话同 clientRequestId 至多一个作业', async () => {
    const j8 = makeJob({ clientRequestId: `req-${randomUUID()}` });
    await jobs.insert(j8);
    expect(
      (await jobs.findByClientRequest(conversationId, j8.clientRequestId!))!.id,
    ).toBe(j8.id);
    expect(
      await jobs.findByClientRequest(conversationId, 'req-missing'),
    ).toBeNull();

    const dup = makeJob({ clientRequestId: j8.clientRequestId });
    await expect(jobs.insert(dup)).rejects.toMatchObject({ code: '23505' });
  });
});
