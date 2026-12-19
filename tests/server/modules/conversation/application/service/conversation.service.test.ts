import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ConversationService } from '@/server/modules/conversation/application/service/conversation.service';
import type { ConversationRepositoryPort } from '@/server/modules/conversation/domain/port/conversation.repository.port';
import type { ConversationEventRepositoryPort } from '@/server/modules/conversation/domain/port/conversation-event.repository.port';
import type { JobRepositoryPort } from '@/server/modules/conversation/domain/port/job.repository.port';
import type { ChatService } from '@/server/modules/conversation/application/service/chat.service';
import type { TransactionPort } from '@/server/infrastructure/database/transaction.port';
import type { WorkspaceService } from '@/server/infrastructure/workspace/workspace.service';
import type { ModelRegistryPort } from '@/server/infrastructure/model-registry/model-registry.port';
import { signals } from '@/server/shared/signal';
import { Role } from '@/shared/types/entities';
import type { Job } from '@/shared/types/job';
import {
  ConversationNotFoundError,
  DuplicateRunError,
  MessageNotFoundError,
  TurnNotRetryableError,
  RunInFlightError,
} from '@/server/modules/conversation/domain/errors';

const cid = 'conv_1';
const CONVERSATION = {
  id: cid,
  userId: 'user_1',
  name: 'c',
  createdAt: new Date(0),
  config: {},
};

function job(overrides: Partial<Job> = {}): Job {
  return {
    id: 'job_1',
    conversationId: cid,
    turnId: 'evt_turn',
    payload: null,
    attempt: 1,
    status: 'running',
    reason: null,
    owner: 'inst_a',
    leaseExpiresAt: new Date(Date.now() + 10_000),
    cancelRequested: false,
    clientRequestId: null,
    ttftMs: null,
    traceId: null,
    upstreamResponseId: null,
    errorCode: null,
    createdAt: new Date(0),
    startedAt: new Date(0),
    finishedAt: null,
    ...overrides,
  };
}

// 控制器直调的应用服务:CRUD/快照 + turn 的建立/重试/取消/终态事务/turn-end 维护。
function setup(opts: { events?: unknown[]; active?: Job[] } = {}) {
  const convRepo = {
    create: vi.fn().mockResolvedValue({ id: 'conv_new' }),
    findById: vi.fn().mockResolvedValue(CONVERSATION),
    update: vi.fn().mockResolvedValue({ id: cid, updated: true }),
    findByWorkspacePath: vi
      .fn()
      .mockResolvedValue([{ id: cid }, { id: 'conv_2' }]),
  } as unknown as ConversationRepositoryPort &
    Record<string, ReturnType<typeof vi.fn>>;
  const appended: Array<{ cid: string; rows: unknown[] }> = [];
  const eventRepo = {
    append: vi.fn(async (c: string, rows: Array<Record<string, unknown>>) => {
      appended.push({ cid: c, rows });
      return rows.map((r, i) => ({
        ...r,
        id: `evt_${appended.length}_${i}`,
        conversationId: c,
        seq: i + 1,
        at: new Date(0),
      }));
    }),
    findByConversationId: vi.fn().mockResolvedValue(opts.events ?? []),
    findRecentByConversation: vi.fn().mockResolvedValue(opts.events ?? []),
    statsForConversations: vi
      .fn()
      .mockResolvedValue(
        new Map([[cid, { count: 3, lastUserMessage: 'last' }]]),
      ),
    acquireConversationLock: vi.fn().mockResolvedValue(undefined),
    deleteFromSeq: vi.fn().mockResolvedValue(7),
  } as unknown as ConversationEventRepositoryPort &
    Record<string, ReturnType<typeof vi.fn>>;
  const jobRepo = {
    insert: vi.fn().mockResolvedValue(undefined),
    claim: vi.fn().mockResolvedValue(null),
    findByClientRequest: vi.fn().mockResolvedValue(null),
    findActiveByConversation: vi.fn().mockResolvedValue(opts.active ?? []),
    findByTurn: vi.fn().mockResolvedValue([]),
    requestCancel: vi.fn().mockResolvedValue({ cancelled: [], running: [] }),
    findById: vi.fn().mockResolvedValue(null),
    finish: vi.fn().mockResolvedValue(true),
    deleteForRewind: vi.fn().mockResolvedValue(1),
  } as unknown as JobRepositoryPort & Record<string, ReturnType<typeof vi.fn>>;
  const workspace = {
    generateEphemeralPath: vi.fn().mockReturnValue('/tmp/eph_1'),
    readFile: vi.fn().mockResolvedValue(null),
  } as unknown as WorkspaceService & Record<string, ReturnType<typeof vi.fn>>;
  const chatService = {
    requireConversation: vi.fn().mockResolvedValue(CONVERSATION),
    sessionContext: vi
      .fn()
      .mockResolvedValue('<session-context>u</session-context>'),
    resolveWorkDir: vi.fn().mockResolvedValue('/tmp/langvis-test-ws'),
    resolveConversationConfig: vi.fn().mockResolvedValue({}),
    resolveConversationWorkspace: vi
      .fn()
      .mockResolvedValue('/tmp/langvis-test-ws'),
  } as unknown as ChatService & Record<string, ReturnType<typeof vi.fn>>;
  const tx: TransactionPort = {
    transaction: vi.fn(<T>(work: () => Promise<T>) => work()),
  } as TransactionPort;
  const registry = {
    resolveContextSize: () => 128_000,
  } as unknown as ModelRegistryPort;
  const service = new ConversationService(
    convRepo,
    eventRepo,
    jobRepo,
    workspace,
    chatService,
    tx,
    registry,
  );
  return {
    service,
    convRepo,
    eventRepo,
    jobRepo,
    chatService,
    workspace,
    appended,
    tx,
  };
}

describe('ConversationService —— CRUD / 快照', () => {
  beforeEach(() => vi.clearAllMocks());

  it('create:未传 workspacePath → 生成临时路径', async () => {
    const { service, convRepo, workspace } = setup();
    await service.create({ name: 'n', userId: 'u1', config: {} });
    expect(workspace.generateEphemeralPath).toHaveBeenCalled();
    expect(convRepo.create).toHaveBeenCalledWith(
      'n',
      'u1',
      {},
      '/tmp/eph_1',
      'web',
    );
  });

  it('update:会话不存在 → NotFound;成功返回更新后的会话', async () => {
    const { service, convRepo } = setup();
    expect(
      await service.update({
        conversationId: cid,
        userId: 'u1',
        name: 'renamed',
      }),
    ).toEqual({
      id: cid,
      updated: true,
    });
    (convRepo.findById as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);
    await expect(
      service.update({ conversationId: 'conv_x', userId: 'u1', name: 'x' }),
    ).rejects.toBeInstanceOf(ConversationNotFoundError);
  });

  it('listByWorkspace:合并 user_input 统计;无统计的会话计数为 0', async () => {
    const { service } = setup();
    expect(await service.listByWorkspace('/ws', 'u1')).toEqual([
      { id: cid, messageCount: 3, lastUserMessage: 'last' },
      { id: 'conv_2', messageCount: 0, lastUserMessage: null },
    ]);
  });

  it('ownsJob:作业不存在 → false,不去查会话', async () => {
    const { service, convRepo } = setup();
    expect(await service.ownsJob('job_missing', 'user_1')).toBe(false);
    expect(convRepo.findById).not.toHaveBeenCalled();
  });

  it('ownsJob:归属跟着会话走——本人 true,别人 false', async () => {
    const { service, jobRepo, convRepo } = setup();
    (jobRepo.findById as ReturnType<typeof vi.fn>).mockResolvedValue(
      job({ id: 'job_1' }),
    );
    expect(await service.ownsJob('job_1', 'user_1')).toBe(true);

    (convRepo.findById as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);
    expect(await service.ownsJob('job_1', 'user_2')).toBe(false);
    expect(convRepo.findById).toHaveBeenCalledWith(cid, 'user_2');
  });

  it('getMessages:会话不属于本人 → NotFound,不读日志也不看作业表', async () => {
    const { service, chatService, eventRepo, jobRepo } = setup();
    (
      chatService.requireConversation as ReturnType<typeof vi.fn>
    ).mockRejectedValue(new ConversationNotFoundError(cid));

    await expect(service.getMessages(cid, 'user_2')).rejects.toBeInstanceOf(
      ConversationNotFoundError,
    );
    expect(chatService.requireConversation).toHaveBeenCalledWith(cid, 'user_2');
    expect(eventRepo.findByConversationId).not.toHaveBeenCalled();
    expect(jobRepo.findActiveByConversation).not.toHaveBeenCalled();
  });

  it('getMessages:只读最近 50 轮的窗口,不整段读日志', async () => {
    const { service, eventRepo } = setup({
      events: [
        {
          id: 'evt_1',
          type: 'user_input',
          seq: 1,
          payload: { content: 'hi', files: null },
          at: new Date(0),
        },
      ],
    });
    const bubbles = await service.getMessages(cid, 'user_1');
    expect(eventRepo.findRecentByConversation).toHaveBeenCalledWith(cid);
    expect(eventRepo.findByConversationId).not.toHaveBeenCalled();
    expect(bubbles.map(b => b.id)).toEqual(['evt_1']);
  });

  it('getMessages:末条输出解 response_user 信封(含实体解码);空转 turn 显示终态原因', async () => {
    let seq = 0;
    const ev = (
      type: string,
      payload: unknown,
      runId: string | null = null,
    ) => ({
      id: `e${++seq}`,
      conversationId: cid,
      seq,
      type,
      runId,
      payload,
      at: new Date(0),
    });
    const { service } = setup({
      events: [
        ev('context', { content: 'ctx' }),
        ev('user_input', { content: 'hi', files: null }),
        ev(
          'assistant_output',
          {
            content:
              '<tool_call><tool>response_user</tool><input><message>hello &amp; hi</message></input></tool_call>',
          },
          'job_1',
        ),
        ev(
          'turn_ended',
          { status: 'completed', attempt: 1, jobId: 'job_1' },
          'job_1',
        ),
        ev('user_input', { content: 'q2', files: null }),
        ev(
          'turn_ended',
          { status: 'failed', attempt: 1, jobId: 'job_2', reason: 'boom' },
          'job_2',
        ),
      ],
    });
    const bubbles = await service.getMessages(cid, 'user_1');
    expect(bubbles.map(b => [b.role, b.content, b.status])).toEqual([
      ['user', 'hi', undefined],
      ['assistant', 'hello & hi', 'completed'],
      ['user', 'q2', undefined],
      ['assistant', 'boom', 'failed'],
    ]);
  });

  it('getMessages:日志里在途 turn 只出带 running 的 user 气泡;排队中的轮次由作业表投影为 pending', async () => {
    const queued = job({
      id: 'job_q',
      turnId: 'evt_q2',
      status: 'pending',
      owner: null,
      payload: { content: 'q2', attachments: null, files: null },
      createdAt: new Date(7),
    });
    const { service } = setup({
      events: [
        {
          id: 'e1',
          conversationId: cid,
          seq: 1,
          type: 'user_input',
          runId: null,
          payload: { content: 'q1', files: null },
          at: new Date(3),
        },
      ],
      active: [job({ status: 'running', owner: 'inst_a' }), queued],
    });
    expect(await service.getMessages(cid, 'user_1')).toEqual([
      {
        id: 'e1',
        role: 'user',
        content: 'q1',
        createdAt: new Date(3),
        status: 'running',
      },
      {
        id: 'evt_q2',
        role: 'user',
        content: 'q2',
        createdAt: new Date(7),
        status: 'pending',
      },
    ]);
  });
});

describe('ConversationService —— turn 与作业', () => {
  beforeEach(() => vi.clearAllMocks());

  it('startTurn:归属校验 → 建 pending 作业(消息随作业排队,此刻不写日志)→ 发入队信号', async () => {
    const { service, jobRepo, appended } = setup();
    const pending = vi.fn();
    const off = signals.on('jobs.pending', pending);
    try {
      const result = await service.startTurn({
        conversationId: cid,
        userId: 'user_1',
        userMessage: { role: Role.USER, content: 'hi' },
      });
      expect(result).toMatchObject({ deduped: false });
      // 排队中的消息不是历史:日志此刻没有任何新行
      expect(appended).toEqual([]);
      expect(jobRepo.insert).toHaveBeenCalledWith(
        expect.objectContaining({
          // 返回给客户端的 jobId/turnId 必须就是入库的那一行(客户端拿它续传/取消/截断)
          id: result.jobId,
          conversationId: cid,
          turnId: result.turnId,
          payload: { content: 'hi', attachments: null, files: null },
          status: 'pending',
          attempt: 1,
        }),
      );
      expect(result.turnId).toMatch(/^evt_/);
      expect(pending).toHaveBeenCalledWith(cid);
    } finally {
      off();
    }
  });

  it('claimJob:认领成功 → 排队的用户消息以 turnId 原样写入日志(同事务、先取会话锁)', async () => {
    const { service, jobRepo, eventRepo, appended, tx } = setup();
    const queued = job({
      status: 'running',
      turnId: 'evt_queued',
      payload: { content: 'q', attachments: null, files: '<file>…</file>' },
    });
    (jobRepo.claim as ReturnType<typeof vi.fn>).mockResolvedValueOnce(queued);
    const lease = new Date(Date.now() + 10_000);

    expect(
      await service.claimJob(
        { id: 'job_1', conversationId: cid },
        'inst_a',
        lease,
      ),
    ).toBe(queued);
    expect(tx.transaction).toHaveBeenCalledTimes(1);
    expect(eventRepo.acquireConversationLock).toHaveBeenCalledWith(cid);
    expect(jobRepo.claim).toHaveBeenCalledWith('job_1', 'inst_a', lease);
    expect(appended).toEqual([
      {
        cid,
        rows: [
          { id: 'evt_queued', type: 'user_input', payload: queued.payload },
        ],
      },
    ]);
  });

  it('claimJob:认领失败 → null 且不写日志;重试 attempt(payload 为空)不再写 user_input', async () => {
    const { service, appended } = setup();
    expect(
      await service.claimJob(
        { id: 'job_1', conversationId: cid },
        'inst_a',
        new Date(),
      ),
    ).toBeNull();
    expect(appended).toEqual([]);

    const retry = job({ turnId: 'evt_turn', payload: null });
    const second = setup();
    (second.jobRepo.claim as ReturnType<typeof vi.fn>).mockResolvedValueOnce(
      retry,
    );
    expect(
      await second.service.claimJob(
        { id: 'job_1', conversationId: cid },
        'inst_a',
        new Date(),
      ),
    ).toBe(retry);
    expect(second.appended).toEqual([]);
  });

  it('startTurn:幂等键命中 → 返回既有作业,不写事件不建作业', async () => {
    const { service, jobRepo, eventRepo, appended } = setup();
    (
      jobRepo.findByClientRequest as ReturnType<typeof vi.fn>
    ).mockResolvedValueOnce(job({ id: 'job_existing', status: 'completed' }));
    const result = await service.startTurn({
      conversationId: cid,
      userId: 'user_1',
      userMessage: { role: Role.USER, content: 'hi' },
      clientRequestId: 'req-1',
    });
    expect(result).toEqual({
      turnId: 'evt_turn',
      jobId: 'job_existing',
      deduped: true,
    });
    expect(appended).toEqual([]);
    expect(jobRepo.insert).not.toHaveBeenCalled();
    void eventRepo;
  });

  it('startTurn:并发同键撞唯一索引 → 事务回滚,返回先到者', async () => {
    const { service, jobRepo, appended } = setup();
    (jobRepo.insert as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      Object.assign(new Error('dup'), { code: '23505' }),
    );
    (
      jobRepo.findByClientRequest as ReturnType<typeof vi.fn>
    ).mockResolvedValueOnce(job({ id: 'job_winner' }));
    const result = await service.startTurn({
      conversationId: cid,
      userId: 'user_1',
      userMessage: { role: Role.USER, content: 'hi' },
      clientRequestId: 'req-1',
    });
    expect(result).toEqual({
      turnId: 'evt_turn',
      jobId: 'job_winner',
      deduped: true,
    });
    expect(appended).toEqual([]);
  });

  it('startTurn:归属校验失败 → NotFound,不写任何东西', async () => {
    const { service, chatService, jobRepo, appended } = setup();
    (
      chatService.requireConversation as ReturnType<typeof vi.fn>
    ).mockRejectedValueOnce(new ConversationNotFoundError(cid));
    await expect(
      service.startTurn({
        conversationId: cid,
        userId: 'stranger',
        userMessage: { role: Role.USER, content: 'x' },
      }),
    ).rejects.toBeInstanceOf(ConversationNotFoundError);
    expect(appended).toEqual([]);
    expect(jobRepo.insert).not.toHaveBeenCalled();
  });

  it('retry:会话锁内检查 → 新 attempt 入队;turn 仍有活跃作业 → 409', async () => {
    const { service, jobRepo, eventRepo } = setup({
      events: [{ id: 'evt_turn', type: 'user_input' }],
    });
    (jobRepo.findByTurn as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      job({ status: 'interrupted', attempt: 1 }),
    ]);
    const created = await service.retry(cid, 'user_1', 'evt_turn');
    expect(created).toMatchObject({
      turnId: 'evt_turn',
      attempt: 2,
      status: 'pending',
    });
    // 检查与插入都在会话锁之后:并发双击在这里串行化
    expect(
      (eventRepo.acquireConversationLock as ReturnType<typeof vi.fn>).mock
        .invocationCallOrder[0],
    ).toBeLessThan(
      (jobRepo.insert as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!,
    );
    expect(jobRepo.insert).toHaveBeenCalledWith(
      expect.objectContaining({ turnId: 'evt_turn', attempt: 2 }),
    );

    (jobRepo.findByTurn as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      job(),
    ]);
    await expect(
      service.retry(cid, 'user_1', 'evt_turn'),
    ).rejects.toBeInstanceOf(DuplicateRunError);
  });

  it('retry:插入撞库层唯一索引(并发双击的后到者)→ 409 DuplicateRun,不发排队信号', async () => {
    const { service, jobRepo } = setup({
      events: [{ id: 'evt_turn', type: 'user_input' }],
    });
    (jobRepo.findByTurn as ReturnType<typeof vi.fn>).mockResolvedValueOnce([
      job({ status: 'interrupted', attempt: 1 }),
    ]);
    (jobRepo.insert as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      Object.assign(
        new Error(
          'duplicate key value violates unique constraint "idx_jobs_one_active_per_turn"',
        ),
        { code: '23505' },
      ),
    );
    const queued = vi.fn();
    const off = signals.on('jobs.pending', queued);
    try {
      await expect(
        service.retry(cid, 'user_1', 'evt_turn'),
      ).rejects.toBeInstanceOf(DuplicateRunError);
    } finally {
      off();
    }
    expect(queued).not.toHaveBeenCalled();
  });

  it('retry:非最新轮次 → 409(新 attempt 只能追加在日志末尾);会话有活跃作业 → 409', async () => {
    const { service, jobRepo } = setup({
      events: [
        { id: 'evt_old', type: 'user_input' },
        { id: 'evt_latest', type: 'user_input' },
      ],
    });
    await expect(
      service.retry(cid, 'user_1', 'evt_old'),
    ).rejects.toBeInstanceOf(TurnNotRetryableError);
    expect(jobRepo.insert).not.toHaveBeenCalled();

    (
      jobRepo.findActiveByConversation as ReturnType<typeof vi.fn>
    ).mockResolvedValueOnce([job({ status: 'pending' })]);
    await expect(
      service.retry(cid, 'user_1', 'evt_latest'),
    ).rejects.toBeInstanceOf(RunInFlightError);
    expect(jobRepo.insert).not.toHaveBeenCalled();
  });

  it('sessionContext:委托会话基础事实(视图末尾的会话环境)', async () => {
    const { service, chatService } = setup();
    expect(await service.sessionContext(cid)).toBe(
      '<session-context>u</session-context>',
    );
    expect(chatService.sessionContext).toHaveBeenCalledWith(cid);
  });

  it('retry:turn 不存在 → MessageNotFound', async () => {
    const { service } = setup({ events: [] });
    await expect(
      service.retry(cid, 'user_1', 'evt_ghost'),
    ).rejects.toBeInstanceOf(MessageNotFoundError);
  });

  it('cancelActive:全部交给仓储——排队作业从未入日志(直接终态、不写事件),运行中的返回给控制面', async () => {
    const { service, jobRepo, appended } = setup();
    (jobRepo.requestCancel as ReturnType<typeof vi.fn>).mockResolvedValueOnce({
      cancelled: [job({ id: 'job_pending', status: 'cancelled' })],
      running: [job({ id: 'job_running' })],
    });
    const res = await service.cancelActive(cid, 'user cancelled');
    expect(jobRepo.requestCancel).toHaveBeenCalledWith(cid, 'user cancelled');
    expect(res.cancelled.map(j => j.id)).toEqual(['job_pending']);
    expect(res.running.map(j => j.id)).toEqual(['job_running']);
    expect(appended).toEqual([]);
  });

  it('finalizeTurn:作业状态迁移成功 → 同事务写(半截)+turn_ended;守卫未过 → 不写事件', async () => {
    const { service, jobRepo, eventRepo, appended } = setup();
    const ok = await service.finalizeTurn({
      job: job(),
      status: 'interrupted',
      reason: 'worker lease expired',
      partial: 'half answer',
      ttftMs: 120,
    });
    expect(ok).toBe(true);
    // 锁序:先取会话锁再动作业行(与认领、截断同序,否则能与并发认领 + 取消围成死锁环)
    expect(
      (eventRepo.acquireConversationLock as ReturnType<typeof vi.fn>).mock
        .invocationCallOrder[0],
    ).toBeLessThan(
      (jobRepo.finish as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0]!,
    );
    expect(jobRepo.finish).toHaveBeenCalledWith('job_1', 'interrupted', {
      reason: 'worker lease expired',
      errorCode: undefined,
      ttftMs: 120,
      tokens: undefined,
      upstreamResponseId: undefined,
    });
    expect(appended[0]!.rows).toEqual([
      {
        type: 'assistant_partial',
        runId: 'job_1',
        payload: { content: 'half answer' },
      },
      {
        type: 'turn_ended',
        runId: 'job_1',
        payload: {
          status: 'interrupted',
          attempt: 1,
          jobId: 'job_1',
          reason: 'worker lease expired',
        },
      },
    ]);

    appended.length = 0;
    (jobRepo.finish as ReturnType<typeof vi.fn>).mockResolvedValueOnce(false);
    expect(
      await service.finalizeTurn({ job: job(), status: 'completed' }),
    ).toBe(false);
    expect(appended).toEqual([]);
  });

  it('recordTerminal:只补事件日志(状态已由仓储收敛)', async () => {
    const { service, jobRepo, appended } = setup();
    await service.recordTerminal(
      job({ status: 'interrupted', reason: 'lease' }),
      'partial text',
    );
    expect(jobRepo.finish).not.toHaveBeenCalled();
    expect(appended[0]!.rows.map(r => (r as { type: string }).type)).toEqual([
      'assistant_partial',
      'turn_ended',
    ]);
  });

  it('activeJob:取最早的活跃作业;无 → null', async () => {
    const { service, jobRepo } = setup({
      active: [job({ status: 'pending' })],
    });
    expect(await service.activeJob(cid)).toEqual({
      jobId: 'job_1',
      turnId: 'evt_turn',
      status: 'pending',
      attempt: 1,
      owner: 'inst_a',
    });
    (
      jobRepo.findActiveByConversation as ReturnType<typeof vi.fn>
    ).mockResolvedValueOnce([]);
    expect(await service.activeJob(cid)).toBeNull();
  });
});

describe('ConversationService —— 截断守卫', () => {
  it('rewind:会话锁内检查 → 无 running → 从锚点 seq 起删除,并发截断信号', async () => {
    const { service, eventRepo, jobRepo } = setup({ active: [] });
    (
      eventRepo.findByConversationId as ReturnType<typeof vi.fn>
    ).mockResolvedValueOnce([
      { id: 'evt_a', type: 'user_input', seq: 3 },
      { id: 'evt_turn', type: 'user_input', seq: 9 },
    ]);
    const truncated = vi.fn();
    const off = signals.on('conversation.truncated', truncated);
    try {
      expect(
        await service.rewind({
          conversationId: cid,
          userId: 'user_1',
          turnId: 'evt_turn',
        }),
      ).toEqual({
        deleted: 7,
      });
    } finally {
      off();
    }
    expect(eventRepo.acquireConversationLock).toHaveBeenCalledWith(cid);
    expect(eventRepo.deleteFromSeq).toHaveBeenCalledWith(cid, 9);
    // 被删 turn 的作业行 + 尚未开始的排队作业一并清掉
    expect(jobRepo.deleteForRewind).toHaveBeenCalledWith(cid, ['evt_turn']);
    expect(truncated).toHaveBeenCalledWith(cid);
  });

  it('rewind:有 running 作业 → 409,不删除', async () => {
    const { service, eventRepo } = setup({ active: [job()] });
    await expect(
      service.rewind({
        conversationId: cid,
        userId: 'user_1',
        turnId: 'evt_turn',
      }),
    ).rejects.toBeInstanceOf(RunInFlightError);
    expect(eventRepo.deleteFromSeq).not.toHaveBeenCalled();
  });

  it('rewind:锚点不是 user_input → MessageNotFound', async () => {
    const { service, eventRepo } = setup({ active: [] });
    (
      eventRepo.findByConversationId as ReturnType<typeof vi.fn>
    ).mockResolvedValueOnce([]);
    await expect(
      service.rewind({
        conversationId: cid,
        userId: 'user_1',
        turnId: 'evt_ghost',
      }),
    ).rejects.toBeInstanceOf(MessageNotFoundError);
  });
});
