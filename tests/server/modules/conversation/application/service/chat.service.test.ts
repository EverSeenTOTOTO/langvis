import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ChatService } from '@/server/modules/conversation/application/service/chat.service';
import type { ConversationEventRepositoryPort } from '@/server/modules/conversation/domain/port/conversation-event.repository.port';
import type { ConversationRepositoryPort } from '@/server/modules/conversation/domain/port/conversation.repository.port';
import type { WorkspaceService } from '@/server/infrastructure/workspace/workspace.service';
import { ConversationNotFoundError } from '@/server/modules/conversation/domain/errors';
import { Role } from '@/shared/types/entities';

function makeEventRepo() {
  return {
    append: vi.fn(async (_cid: string, rows: Array<Record<string, unknown>>) =>
      rows.map((r, i) => ({
        ...r,
        id: `evt_${i}`,
        conversationId: _cid,
        seq: i + 1,
        at: new Date(0),
      })),
    ),
    findByConversationId: vi.fn().mockResolvedValue([]),
    findOpenRuns: vi.fn().mockResolvedValue([]),
    deleteFromSeq: vi.fn().mockResolvedValue(0),
    statsForConversations: vi.fn().mockResolvedValue(new Map()),
  } as unknown as ConversationEventRepositoryPort & {
    append: ReturnType<typeof vi.fn>;
    findByConversationId: ReturnType<typeof vi.fn>;
    findOpenRuns: ReturnType<typeof vi.fn>;
  };
}

function makeConvRepo() {
  return {
    findById: vi.fn().mockResolvedValue(null),
  } as unknown as ConversationRepositoryPort & {
    findById: ReturnType<typeof vi.fn>;
  };
}

function makeWorkspace() {
  return {
    getWorkDir: vi.fn().mockResolvedValue('/tmp/workdir'),
    environmentSnapshot: vi
      .fn()
      .mockResolvedValue("Today's date: Friday, October 2, 2026"),
    readFile: vi.fn().mockResolvedValue(null),
  } as unknown as WorkspaceService;
}

function setup() {
  const eventRepo = makeEventRepo();
  const convRepo = makeConvRepo();
  const workspace = makeWorkspace();
  const service = new ChatService(eventRepo, convRepo, workspace);
  return { service, eventRepo, convRepo, workspace };
}

describe('ChatService（事件日志版）', () => {
  beforeEach(() => vi.clearAllMocks());

  describe('activate', () => {
    it('首激活追加 context 事件(含 userId 与环境快照);无 system prompt 持久化', async () => {
      const { service, eventRepo } = setup();
      (eventRepo.findByConversationId as any).mockResolvedValue([]);

      await service.activate({ conversationId: 'conv_1', userId: 'user_1' });

      expect(eventRepo.append).toHaveBeenCalledWith('conv_1', [
        expect.objectContaining({
          type: 'context',
          payload: expect.objectContaining({
            content: expect.stringContaining('<session-context>'),
          }),
        }),
      ]);
      const content = (eventRepo.append as any).mock.calls[0][1][0].payload
        .content as string;
      expect(content).toContain('User ID: user_1');
      expect(content).toContain("Today's date");
    });

    it('已有 context 事件时跳过（幂等）', async () => {
      const { service, eventRepo } = setup();
      (eventRepo.findByConversationId as any).mockResolvedValue([
        { id: 'e1', type: 'context' },
      ]);

      await service.activate({ conversationId: 'conv_1', userId: 'user_1' });

      expect(eventRepo.append).not.toHaveBeenCalled();
    });
  });

  describe('startTurn', () => {
    it('归属校验失败 → NotFound,不落事件', async () => {
      const { service, eventRepo } = setup();

      await expect(
        service.startTurn({
          conversationId: 'conv_1',
          userId: 'user_1',
          userMessage: { role: Role.USER, content: 'hi' },
        }),
      ).rejects.toBeInstanceOf(ConversationNotFoundError);
      expect(eventRepo.append).not.toHaveBeenCalled();
    });

    it('追加 user_input 事件(含 @file 展开),返回 turnId/turnEvent/workDir', async () => {
      const { service, eventRepo, convRepo } = setup();
      (convRepo.findById as any).mockResolvedValue({
        id: 'conv_1',
        config: {},
        workspacePath: '/tmp/langvis-test-ws',
      });

      const turn = await service.startTurn({
        conversationId: 'conv_1',
        userId: 'user_1',
        userMessage: { role: Role.USER, content: 'hi' },
      });

      expect(eventRepo.append).toHaveBeenCalledWith('conv_1', [
        expect.objectContaining({
          type: 'user_input',
          payload: expect.objectContaining({ content: 'hi' }),
        }),
      ]);
      expect(turn.turnId).toBe('evt_0');
      expect(turn.turnEvent.type).toBe('user_input');
      expect(turn.workDir).toBe('/tmp/langvis-test-ws');
    });
  });

  describe('appendRunEnded / markInterruptedRuns', () => {
    it('appendRunEnded 幂等:重复追加撞部分唯一索引 → 吞错不抛', async () => {
      const { service, eventRepo } = setup();
      (eventRepo.append as any).mockRejectedValueOnce(
        new Error('duplicate key'),
      );

      await expect(
        service.appendRunEnded('conv_1', 'run_1', 'failed', 'x'),
      ).resolves.toBeUndefined();
    });

    it('markInterruptedRuns:开口 run 逐个驱至 failed', async () => {
      const { service, eventRepo } = setup();
      (eventRepo.findOpenRuns as any).mockResolvedValue([
        { conversationId: 'conv_1', runId: 'run_1', parentRunId: null },
        { conversationId: 'conv_2', runId: 'run_2', parentRunId: null },
      ]);

      const count = await service.markInterruptedRuns('Generation interrupted');

      expect(count).toBe(2);
      expect(eventRepo.append).toHaveBeenCalledTimes(2);
      expect(eventRepo.append).toHaveBeenCalledWith('conv_1', [
        expect.objectContaining({
          type: 'run_ended',
          runId: 'run_1',
          payload: { status: 'failed', reason: 'Generation interrupted' },
        }),
      ]);
    });
  });

  describe('findOpenRuns / deleteEventsFromSeq', () => {
    it('按会话过滤开口 run;删除按 seq 委托', async () => {
      const { service, eventRepo } = setup();
      (eventRepo.findOpenRuns as any).mockResolvedValue([
        { conversationId: 'conv_1', runId: 'run_1', parentRunId: null },
        { conversationId: 'conv_2', runId: 'run_2', parentRunId: null },
      ]);

      const runs = await service.findOpenRuns('conv_1');
      expect(runs).toEqual(['run_1']);

      await service.deleteEventsFromSeq('conv_1', 5);
      expect(eventRepo.deleteFromSeq).toHaveBeenCalledWith('conv_1', 5);
    });
  });
});
