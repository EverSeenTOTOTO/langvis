import { describe, it, beforeEach, vi, expect } from 'vitest';
import type { Request } from 'express';
import { ConversationController } from '@/server/modules/conversation/conversation.controller';

// 控制器是 HTTP 适配:读历史只管把当前登录用户交给服务;归属校验与快照内容都在 ConversationService 的单测里。
describe('ConversationController（读历史）', () => {
  const mockReq = (userId?: string) =>
    ({ user: userId ? { id: userId } : undefined }) as Request;
  const conversationService = { getMessages: vi.fn() };
  let controller: ConversationController;

  beforeEach(() => {
    vi.clearAllMocks();
    controller = new ConversationController(
      {} as never,
      {} as never,
      conversationService as never,
    );
  });

  it('未登录 → 401', async () => {
    await expect(
      controller.getMessagesByConversationId('conv_1', mockReq()),
    ).rejects.toMatchObject({ status: 401 });
  });

  it('以当前登录用户取快照,原样返回气泡', async () => {
    const bubbles = [{ id: 'evt_1', role: 'user', content: 'hi' }];
    conversationService.getMessages.mockResolvedValue(bubbles);
    await expect(
      controller.getMessagesByConversationId('conv_1', mockReq('u1')),
    ).resolves.toBe(bubbles);
    expect(conversationService.getMessages).toHaveBeenCalledWith(
      'conv_1',
      'u1',
    );
  });
});
