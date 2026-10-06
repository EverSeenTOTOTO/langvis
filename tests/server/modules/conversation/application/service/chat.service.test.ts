import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ChatService } from '@/server/modules/conversation/application/service/chat.service';
import type { MessageRepositoryPort } from '@/server/modules/conversation/domain/port/message.repository.port';
import type { ConversationRepositoryPort } from '@/server/modules/conversation/domain/port/conversation.repository.port';
import type { AgentRunRepositoryPort } from '@/server/modules/agent/domain/port/agent-run.repository.port';
import type { TransactionPort } from '@/server/infrastructure/database/transaction.port';
import type { WorkspaceService } from '@/server/infrastructure/workspace/workspace.service';
import { Role } from '@/shared/entities/Message';
import { ConversationNotFoundError } from '@/server/modules/conversation/domain/errors';

function makeMockMessageRepo(): MessageRepositoryPort {
  return {
    batchCreate: vi.fn().mockResolvedValue([]),
    findByConversationId: vi.fn().mockResolvedValue([]),
    findByAgentRunIds: vi.fn().mockResolvedValue([]),
    findLastAssistantMessage: vi.fn().mockResolvedValue(null),
    findById: vi.fn().mockResolvedValue(null),
    save: vi.fn().mockResolvedValue({} as any),
    batchDeleteInConversation: vi.fn().mockResolvedValue(undefined),
    update: vi.fn().mockResolvedValue(null),
    deleteAfter: vi.fn(),
    statsForConversations: vi
      .fn()
      .mockResolvedValue(new Map())
      .mockResolvedValue(false),
  };
}

function makeMockAgentRunRepo(): AgentRunRepositoryPort {
  return {
    save: vi.fn().mockResolvedValue({} as any),
    findById: vi.fn().mockResolvedValue(null),
    findByIds: vi.fn().mockResolvedValue([]),
    findNonTerminal: vi.fn().mockResolvedValue([]),
    update: vi.fn().mockResolvedValue(null),
    commit: vi.fn().mockResolvedValue(null),
    checkpoint: vi.fn().mockResolvedValue(null),
  };
}

function makeMockWorkspace(): WorkspaceService {
  return {
    getWorkDir: vi.fn().mockResolvedValue('/tmp/workdir'),
    environmentSnapshot: vi
      .fn()
      .mockResolvedValue("Today's date: Friday, October 2, 2026"),
  } as unknown as WorkspaceService;
}

function makeMockConvRepo(): ConversationRepositoryPort {
  return {
    findById: vi.fn().mockResolvedValue(null),
  } as unknown as ConversationRepositoryPort;
}

/** 直跑 work 的 tx stub：事务边界存在但无 DB，断言 repo 调用参数不受事务包裹影响。 */
function makeTxStub(): TransactionPort {
  return {
    transaction: vi.fn(<T>(work: () => Promise<T>) => work()),
  } as TransactionPort;
}

describe('ChatService', () => {
  let service: ChatService;
  let messageRepo: MessageRepositoryPort;
  let agentRunRepo: AgentRunRepositoryPort;
  let workspace: WorkspaceService;
  let convRepo: ConversationRepositoryPort;

  beforeEach(() => {
    messageRepo = makeMockMessageRepo();
    agentRunRepo = makeMockAgentRunRepo();
    workspace = makeMockWorkspace();
    convRepo = makeMockConvRepo();
    service = new ChatService(
      messageRepo,
      convRepo,
      agentRunRepo,
      makeTxStub(),
      workspace,
    );
  });

  // ═══ 删除 ═══

  describe('deleteMessages', () => {
    it('delegates to the message repository with the given ids', async () => {
      await service.deleteMessages('conv_1', ['m1', 'm2']);
      expect(messageRepo.batchDeleteInConversation).toHaveBeenCalledWith(
        'conv_1',
        ['m1', 'm2'],
      );
    });
  });

  // ═══ 消息构建 ═══

  describe('activate', () => {
    it('creates activation messages when no existing messages', async () => {
      (messageRepo.findByConversationId as any).mockResolvedValue([]);

      await service.activate({
        conversationId: 'conv_1',
        userId: 'user_1',
        systemPrompt: 'You are helpful',
      });

      expect(messageRepo.batchCreate).toHaveBeenCalledWith(
        'conv_1',
        expect.arrayContaining([
          expect.objectContaining({ role: Role.SYSTEM }),
          expect.objectContaining({
            role: Role.USER,
            meta: { kind: 'context' },
          }),
        ]),
      );
      const contextMessage = (
        messageRepo.batchCreate as any
      ).mock.calls[0][1].find((m: any) => m.meta?.kind === 'context');
      expect(contextMessage.content).toContain(
        '<session-context>\nUser ID: user_1',
      );
      expect(contextMessage.content).toContain(
        "Today's date: Friday, October 2, 2026",
      );
    });

    it('skips if messages already exist', async () => {
      (messageRepo.findByConversationId as any).mockResolvedValue([
        { id: 'msg_existing', role: Role.SYSTEM, content: 'old prompt' },
      ]);

      await service.activate({
        conversationId: 'conv_1',
        userId: 'user_1',
        systemPrompt: 'You are helpful',
      });

      expect(messageRepo.batchCreate).not.toHaveBeenCalled();
    });
  });

  describe('appendMessage', () => {
    it('creates user + assistant message pair（不再全量拉取历史）', async () => {
      const result = await service.appendMessage({
        conversationId: 'conv_1',
        userMessage: { role: Role.USER, content: 'Hello' },
        assistantId: 'msg_assist',
      });

      expect(result.assistantId).toBe('msg_assist');
      expect(messageRepo.findByConversationId).not.toHaveBeenCalled();
      expect(messageRepo.batchCreate).toHaveBeenCalledWith(
        'conv_1',
        expect.arrayContaining([
          expect.objectContaining({ role: Role.USER, content: 'Hello' }),
          expect.objectContaining({ role: Role.ASSIST }),
        ]),
      );
    });
  });

  // ═══ BC 跨边界组合查询 ═══

  describe('findActiveAssistantMessages', () => {
    it('composes query across Message + AgentRun repos', async () => {
      const messages = [
        {
          id: 'msg_1',
          role: Role.ASSIST,
          agentRunId: 'run_1',
          content: '',
          createdAt: new Date(),
          conversationId: 'conv_1',
        },
        {
          id: 'msg_2',
          role: Role.ASSIST,
          agentRunId: 'run_2',
          content: '',
          createdAt: new Date(),
          conversationId: 'conv_1',
        },
        {
          id: 'msg_3',
          role: Role.USER,
          content: '',
          createdAt: new Date(),
          conversationId: 'conv_1',
        },
      ];
      (messageRepo.findByConversationId as any).mockResolvedValue(messages);
      (agentRunRepo.findByIds as any).mockResolvedValue([
        { id: 'run_1', status: 'running' },
        { id: 'run_2', status: 'completed' },
      ]);

      const result = await service.findActiveAssistantMessages('conv_1');

      expect(result).toHaveLength(1);
      expect(result[0].id).toBe('msg_1');
    });

    it('returns empty when no active runs', async () => {
      const messages = [
        {
          id: 'msg_1',
          role: Role.ASSIST,
          agentRunId: 'run_1',
          content: '',
          createdAt: new Date(),
          conversationId: 'conv_1',
        },
      ];
      (messageRepo.findByConversationId as any).mockResolvedValue(messages);
      (agentRunRepo.findByIds as any).mockResolvedValue([
        { id: 'run_1', status: 'completed' },
      ]);

      const result = await service.findActiveAssistantMessages('conv_1');

      expect(result).toHaveLength(0);
    });

    it('轮次工件行（meta.kind）不参与孤儿对账——崩溃恢复不覆写轮次明细', async () => {
      (messageRepo.findByConversationId as any).mockResolvedValue([
        {
          id: 'msg_1',
          role: Role.ASSIST,
          agentRunId: 'run_1',
          content: '',
          createdAt: new Date(),
          conversationId: 'conv_1',
        },
        {
          id: 'msg_r1',
          role: Role.ASSIST,
          agentRunId: 'run_1',
          meta: { kind: 'run_action' },
          content: '<tool_call>…',
          createdAt: new Date(),
          conversationId: 'conv_1',
        },
      ]);
      (agentRunRepo.findByIds as any).mockResolvedValue([
        { id: 'run_1', status: 'running' },
      ]);

      const result = await service.findActiveAssistantMessages('conv_1');

      expect(result.map(m => m.id)).toEqual(['msg_1']);
    });
  });

  describe('markMessagesTerminated', () => {
    it('updates Message content + AgentRun status (failed)', async () => {
      const messages = [
        {
          id: 'msg_1',
          role: Role.ASSIST,
          agentRunId: 'run_1',
          content: '',
          createdAt: new Date(),
          conversationId: 'conv_1',
        },
        {
          id: 'msg_2',
          role: Role.ASSIST,
          agentRunId: 'run_2',
          content: '',
          createdAt: new Date(),
          conversationId: 'conv_1',
        },
      ];

      await service.markMessagesTerminated(
        messages,
        'failed',
        'Generation interrupted',
      );

      expect(messageRepo.update).toHaveBeenCalledWith('msg_1', {
        content: 'Generation interrupted',
      });
      expect(messageRepo.update).toHaveBeenCalledWith('msg_2', {
        content: 'Generation interrupted',
      });
      expect(agentRunRepo.update).toHaveBeenCalledWith('run_1', {
        status: 'failed',
        completedAt: expect.any(Date),
      });
      expect(agentRunRepo.update).toHaveBeenCalledWith('run_2', {
        status: 'failed',
        completedAt: expect.any(Date),
      });
    });

    it('propagates cancelled status + reason as content', async () => {
      const messages = [
        {
          id: 'msg_1',
          role: Role.ASSIST,
          agentRunId: 'run_1',
          content: '',
          createdAt: new Date(),
          conversationId: 'conv_1',
        },
      ];

      await service.markMessagesTerminated(messages, 'cancelled', 'Cancelled');

      expect(messageRepo.update).toHaveBeenCalledWith('msg_1', {
        content: 'Cancelled',
      });
      expect(agentRunRepo.update).toHaveBeenCalledWith('run_1', {
        status: 'cancelled',
        completedAt: expect.any(Date),
      });
    });

    it('skips AgentRun update when no agentRunId', async () => {
      const messages = [
        {
          id: 'msg_1',
          role: Role.USER,
          agentRunId: null,
          content: '',
          createdAt: new Date(),
          conversationId: 'conv_1',
        },
      ];

      await service.markMessagesTerminated(messages, 'failed', 'Error');

      expect(messageRepo.update).toHaveBeenCalledTimes(1);
      expect(agentRunRepo.update).not.toHaveBeenCalled();
    });

    it('agentRun 更新抛错时整体回滚：不吞错、事务边界包裹两表写', async () => {
      // tx stub 暴露 work 本体：work 内 agentRunRepo.update 抛错 → 冒泡（事务回滚由真实 DatabaseService 实现，此处理论等价：错误可见即回滚承诺）。
      const tx = makeTxStub();
      const svc = new ChatService(
        messageRepo,
        convRepo,
        agentRunRepo,
        tx,
        workspace,
      );
      const messages = [
        {
          id: 'msg_1',
          role: Role.ASSIST,
          agentRunId: 'run_1',
          content: '',
          createdAt: new Date(),
          conversationId: 'conv_1',
        },
      ];
      (agentRunRepo.update as any).mockRejectedValue(
        new Error('lock conflict'),
      );

      await expect(
        svc.markMessagesTerminated(messages, 'failed', 'Error'),
      ).rejects.toThrow('lock conflict');
      // 事务边界确实包裹了两表写（work 被作为整体执行）。
      expect(tx.transaction).toHaveBeenCalledTimes(1);
    });
  });

  describe('markInterruptedRuns', () => {
    it('把所有非终态 run 标记 failed 并更新其消息文案', async () => {
      (agentRunRepo.findNonTerminal as any).mockResolvedValue([
        { id: 'run_1' },
        { id: 'run_2' },
      ]);
      (messageRepo.findByAgentRunIds as any).mockResolvedValue([
        { id: 'msg_1', agentRunId: 'run_1' },
        { id: 'msg_2', agentRunId: 'run_2' },
      ]);

      const count = await service.markInterruptedRuns('Generation interrupted');

      expect(count).toBe(2);
      expect(messageRepo.update).toHaveBeenCalledWith('msg_1', {
        content: 'Generation interrupted',
      });
      expect(agentRunRepo.update).toHaveBeenCalledWith('run_1', {
        status: 'failed',
        completedAt: expect.any(Date),
      });
    });

    it('无非终态 run 时返回 0 且不查消息', async () => {
      const count = await service.markInterruptedRuns('x');

      expect(count).toBe(0);
      expect(messageRepo.findByAgentRunIds).not.toHaveBeenCalled();
    });

    it('run 有已持久化事件 → 文案用投影的部分回复，run 仍标 failed', async () => {
      const runEvents = [
        { type: 'start', runId: 'run_1', at: 1 },
        { type: 'thought', runId: 'run_1', at: 2, content: 'think' },
        { type: 'text_chunk', runId: 'run_1', at: 3, content: 'partial reply' },
      ];
      (agentRunRepo.findNonTerminal as any).mockResolvedValue([
        { id: 'run_1', events: runEvents },
      ]);
      (messageRepo.findByAgentRunIds as any).mockResolvedValue([
        { id: 'msg_1', agentRunId: 'run_1' },
      ]);

      const count = await service.markInterruptedRuns('interrupted');

      expect(count).toBe(1);
      expect(messageRepo.update).toHaveBeenCalledWith('msg_1', {
        content: 'partial reply',
      });
      expect(agentRunRepo.update).toHaveBeenCalledWith('run_1', {
        status: 'failed',
        completedAt: expect.any(Date),
      });
    });

    it('轮次工件行（meta.kind）不被覆写——崩溃后部分轮次明细原样保留', async () => {
      (agentRunRepo.findNonTerminal as any).mockResolvedValue([
        { id: 'run_1', events: [] },
      ]);
      (messageRepo.findByAgentRunIds as any).mockResolvedValue([
        { id: 'msg_ph', agentRunId: 'run_1' },
        {
          id: 'msg_r1',
          agentRunId: 'run_1',
          meta: { kind: 'run_action' },
        },
        {
          id: 'msg_o1',
          agentRunId: 'run_1',
          meta: { kind: 'run_observation' },
        },
      ]);

      await service.markInterruptedRuns('interrupted');

      expect(messageRepo.update).toHaveBeenCalledTimes(1);
      expect(messageRepo.update).toHaveBeenCalledWith('msg_ph', {
        content: 'interrupted',
      });
    });
  });

  // ═══ 其他 ═══

  describe('persistAgentRunId', () => {
    it('writes agentRunId to Message (fire-and-forget)', () => {
      service.persistAgentRunId('msg_1', 'run_1');
      expect(messageRepo.update).toHaveBeenCalledWith('msg_1', {
        agentRunId: 'run_1',
      });
    });
  });

  // ═══ 归属校验 / turn 编排 (从 handler 下沉至此) ═══

  describe('requireConversation', () => {
    it('returns conversation when found for owner', async () => {
      const conv = { id: 'conv_1', userId: 'user_1', config: {} } as any;
      (convRepo.findById as any).mockResolvedValue(conv);

      await expect(
        service.requireConversation('conv_1', 'user_1'),
      ).resolves.toBe(conv);
      expect(convRepo.findById).toHaveBeenCalledWith('conv_1', 'user_1');
    });

    it('throws NotFound when missing or not owned (repo-scoped 统一 NotFound)', async () => {
      (convRepo.findById as any).mockResolvedValue(null);

      await expect(
        service.requireConversation('conv_1', 'user_1'),
      ).rejects.toBeInstanceOf(ConversationNotFoundError);
    });
  });

  describe('startTurn', () => {
    it('requireConversation → appendMessage; derives userConfig', async () => {
      const conv = {
        id: 'conv_1',
        userId: 'user_1',
        config: { model: { modelId: 'm1' } },
      } as any;
      (convRepo.findById as any).mockResolvedValue(conv);
      (messageRepo.findByConversationId as any).mockResolvedValue([
        { id: 'msg_sys', role: Role.SYSTEM, content: 'SYS PROMPT' },
      ]);

      const result = await service.startTurn({
        conversationId: 'conv_1',
        userId: 'user_1',
        userMessage: { role: Role.USER, content: 'hi' },
      });

      expect(result.userConfig).toEqual({ model: { modelId: 'm1' } });
      expect(result.userMessage.role).toBe(Role.USER);
      expect(result.assistantMessage.role).toBe(Role.ASSIST);
    });

    it('throws NotFound when conversation missing', async () => {
      (convRepo.findById as any).mockResolvedValue(null);

      await expect(
        service.startTurn({
          conversationId: 'conv_1',
          userId: 'user_1',
          userMessage: { role: Role.USER, content: 'hi' },
        }),
      ).rejects.toBeInstanceOf(ConversationNotFoundError);
    });
  });

  describe('persistAssistantContent', () => {
    it('转发终态文案持久化，返回更新后的消息（投影由 live view 完成，不在本层）', async () => {
      (messageRepo.update as any).mockResolvedValue({
        id: 'msg_1',
        content: 'Hello',
      });

      const msg = await service.persistAssistantContent('msg_1', 'Hello');

      expect(messageRepo.update).toHaveBeenCalledWith('msg_1', {
        content: 'Hello',
      });
      expect(msg).toEqual({ id: 'msg_1', content: 'Hello' });
    });

    it('只做持久化：不触发压缩/落盘（那些是 turn-end transform 职责）', async () => {
      (messageRepo.update as any).mockResolvedValue({ id: 'msg_1' });
      await service.persistAssistantContent('msg_1', 'Hello');
      expect(messageRepo.batchCreate).not.toHaveBeenCalled();
    });
  });
});
