import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ChatService } from '@/server/modules/conversation/application/service/chat.service';
import type { ConversationEventRepositoryPort } from '@/server/modules/conversation/domain/port/conversation-event.repository.port';
import type { ConversationRepositoryPort } from '@/server/modules/conversation/domain/port/conversation.repository.port';
import type { WorkspaceService } from '@/server/infrastructure/workspace/workspace.service';
import { ConversationNotFoundError } from '@/server/modules/conversation/domain/errors';

// 会话基础事实:激活(context 事件)、工作目录、归属校验、配置解析。turn/作业编排在 ConversationService。

function setup(opts: { events?: unknown[]; conversation?: unknown } = {}) {
  const eventRepo = {
    append: vi.fn(async (_cid: string, rows: Array<Record<string, unknown>>) =>
      rows.map((r, i) => ({
        ...r,
        id: `evt_${i}`,
        conversationId: _cid,
        seq: i + 1,
        at: new Date(0),
      })),
    ),
    findByConversationId: vi.fn().mockResolvedValue(opts.events ?? []),
    statsForConversations: vi.fn().mockResolvedValue(new Map()),
  } as unknown as ConversationEventRepositoryPort &
    Record<string, ReturnType<typeof vi.fn>>;
  const convRepo = {
    findById: vi.fn().mockResolvedValue(opts.conversation ?? null),
  } as unknown as ConversationRepositoryPort &
    Record<string, ReturnType<typeof vi.fn>>;
  const workspace = {
    getWorkDir: vi.fn().mockResolvedValue('/tmp/workdir'),
    environmentSnapshot: vi
      .fn()
      .mockResolvedValue("Today's date: Friday, October 2, 2026"),
    readFile: vi.fn().mockResolvedValue(null),
  } as unknown as WorkspaceService;
  const service = new ChatService(eventRepo, convRepo, workspace);
  return { service, eventRepo, convRepo, workspace };
}

describe('ChatService（会话基础事实）', () => {
  beforeEach(() => vi.clearAllMocks());

  it('activate:首激活写 context 事件(含 userId 与环境快照)', async () => {
    const { service, eventRepo } = setup({ events: [] });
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

  it('activate:已有 context 事件 → 幂等跳过', async () => {
    const { service, eventRepo } = setup({
      events: [{ id: 'e1', type: 'context' }],
    });
    await service.activate({ conversationId: 'conv_1', userId: 'user_1' });
    expect(eventRepo.append).not.toHaveBeenCalled();
  });

  it('requireConversation:归属校验,不存在 → NotFound(不泄露存在性)', async () => {
    const { service } = setup({ conversation: null });
    await expect(
      service.requireConversation('conv_x', 'user_1'),
    ).rejects.toBeInstanceOf(ConversationNotFoundError);
  });

  it('resolveWorkDir:优先会话 workspacePath;配置解析经 configSchema', async () => {
    const { service, workspace } = setup({
      conversation: {
        id: 'conv_1',
        workspacePath: '/tmp/langvis-chat-ws',
        config: { model: { modelId: 'm1' } },
      },
    });
    expect(await service.resolveWorkDir('conv_1', 'user_1')).toBe(
      '/tmp/langvis-chat-ws',
    );
    expect(await service.resolveConversationWorkspace('conv_1')).toBe(
      '/tmp/langvis-chat-ws',
    );
    expect(workspace.getWorkDir).not.toHaveBeenCalled();

    const config = await service.resolveConversationConfig('conv_1');
    expect(config).toMatchObject({ model: { modelId: 'm1' } });
  });

  it('会话无 workspacePath → 回退工作目录服务', async () => {
    const { service, workspace } = setup({
      conversation: { id: 'conv_1', workspacePath: null },
    });
    expect(await service.resolveWorkDir('conv_1', 'user_1')).toBe(
      '/tmp/workdir',
    );
    expect(workspace.getWorkDir).toHaveBeenCalledWith('conv_1');
  });
});
