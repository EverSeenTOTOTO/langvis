import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ChatService } from '@/server/modules/conversation/application/service/chat.service';
import type { ConversationRepositoryPort } from '@/server/modules/conversation/domain/port/conversation.repository.port';
import type { WorkspaceService } from '@/server/infrastructure/workspace/workspace.service';
import { ConversationNotFoundError } from '@/server/modules/conversation/domain/errors';

// 会话基础事实:会话环境(视图末尾)、工作目录、归属校验、配置解析。turn/作业编排在 ConversationService。

function setup(opts: { conversation?: unknown } = {}) {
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
  const service = new ChatService(convRepo, workspace);
  return { service, convRepo, workspace };
}

describe('ChatService（会话基础事实）', () => {
  beforeEach(() => vi.clearAllMocks());

  it('sessionContext:每次现算,环境快照原样包进标签(不带用户 id)', async () => {
    const { service, workspace } = setup({
      conversation: {
        id: 'conv_1',
        userId: 'user_1',
        workspacePath: '/tmp/ws',
      },
    });

    const first = await service.sessionContext('conv_1');
    const second = await service.sessionContext('conv_1');

    expect(first).toBe(
      "<session-context>\nToday's date: Friday, October 2, 2026\n</session-context>",
    );
    expect(second).toBe(first); // 同一环境快照下确定性输出
    expect(workspace.environmentSnapshot).toHaveBeenCalledTimes(2);
  });

  it('sessionContext:会话不存在 → null', async () => {
    const { service, workspace } = setup({ conversation: null });
    expect(await service.sessionContext('conv_x')).toBeNull();
    expect(workspace.environmentSnapshot).not.toHaveBeenCalled();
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
