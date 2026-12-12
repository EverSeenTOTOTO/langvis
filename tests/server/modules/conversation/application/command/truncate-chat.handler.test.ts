import { describe, it, expect, vi } from 'vitest';
import { TruncateChatHandler } from '@/server/modules/conversation/application/command/truncate-chat.handler';
import type { ChatService } from '@/server/modules/conversation/application/service/chat.service';
import type { SessionManager } from '@/server/modules/conversation/application/service/session-manager';
import { TruncateConversationCommand } from '@/server/modules/conversation/contracts';
import { MessageNotFoundError } from '@/server/modules/conversation/domain/errors';
import type { ConversationEvent } from '@/shared/types/conversation-event';

function ev(id: string, seq: number, type: string): ConversationEvent {
  return {
    id,
    conversationId: 'conv_1',
    seq,
    type: type as ConversationEvent['type'],
    runId: null,
    parentRunId: null,
    payload: {} as never,
    at: new Date(0),
  };
}

const EVENTS: ConversationEvent[] = [
  ev('e_ctx', 1, 'context'),
  ev('e_u1', 2, 'user_input'),
  ev('e_run1', 3, 'run_started'),
  ev('e_a1', 4, 'assistant_output'),
  ev('e_end1', 5, 'run_ended'),
  ev('e_u2', 6, 'user_input'),
  ev('e_run2', 7, 'run_started'),
  ev('e_a2', 8, 'assistant_output'),
  ev('e_end2', 9, 'run_ended'),
];

function setup(opts: { hasCtx?: boolean } = {}) {
  const remaining: ConversationEvent[] = [
    ev('e_ctx', 1, 'context'),
    ev('e_u1', 2, 'user_input'),
  ];
  const chatService = {
    requireConversation: vi.fn().mockResolvedValue(undefined),
    getConversationEvents: vi.fn(async () =>
      opts.hasCtx === false ? EVENTS : EVENTS,
    ),
    deleteEventsFromSeq: vi.fn().mockResolvedValue(4),
  } as unknown as ChatService & {
    deleteEventsFromSeq: ReturnType<typeof vi.fn>;
  };
  const ctx = { events: [...EVENTS], runtimeConfig: {} };
  const sessionManager = {
    hasCtx: vi.fn().mockReturnValue(opts.hasCtx ?? true),
    getCtx: vi.fn(() => ctx),
    cancelAllActiveRuns: vi.fn().mockResolvedValue(undefined),
    awaitMaintenance: vi.fn().mockResolvedValue(undefined),
    activateContext: vi.fn(),
  } as unknown as SessionManager;
  const handler = new TruncateChatHandler(chatService, sessionManager);
  return { handler, chatService, sessionManager, remaining, ctx };
}

describe('TruncateChatHandler（事件日志截断）', () => {
  it('锚定 user_input 事件,删 seq 起点及之后,重置 ctx 为剩余事件', async () => {
    const { handler, chatService, sessionManager } = setup();
    // getConversationEvents 第二次调用(截断后重置)返回剩余
    (chatService.getConversationEvents as any)
      .mockResolvedValueOnce(EVENTS)
      .mockResolvedValueOnce([
        ev('e_ctx', 1, 'context'),
        ev('e_u1', 2, 'user_input'),
      ]);

    await handler.execute(
      new TruncateConversationCommand('conv_1', 'e_u2', 'user_1'),
    );

    expect(sessionManager.cancelAllActiveRuns).toHaveBeenCalledWith(
      'conv_1',
      'Retry truncation',
    );
    expect(sessionManager.awaitMaintenance).toHaveBeenCalledWith('conv_1');
    expect(chatService.deleteEventsFromSeq).toHaveBeenCalledWith('conv_1', 6);
    expect(sessionManager.activateContext).toHaveBeenCalledWith(
      'conv_1',
      [
        expect.objectContaining({ id: 'e_ctx' }),
        expect.objectContaining({ id: 'e_u1' }),
      ],
      expect.anything(),
    );
  });

  it('取消活跃 run 先于删除（防投影器向已截断的日志尾追加）', async () => {
    const { handler, sessionManager, chatService } = setup();
    const order: string[] = [];
    (sessionManager.cancelAllActiveRuns as any).mockImplementation(
      async () => void order.push('cancel'),
    );
    (chatService.deleteEventsFromSeq as any).mockImplementation(
      async () => void order.push('delete'),
    );

    await handler.execute(
      new TruncateConversationCommand('conv_1', 'e_u2', 'user_1'),
    );

    expect(order).toEqual(['cancel', 'delete']);
  });

  it('锚点缺失或非 user_input → MessageNotFoundError,不删', async () => {
    const { handler, chatService } = setup();

    await expect(
      handler.execute(
        new TruncateConversationCommand('conv_1', 'e_a1', 'user_1'),
      ),
    ).rejects.toBeInstanceOf(MessageNotFoundError);

    await expect(
      handler.execute(
        new TruncateConversationCommand('conv_1', 'ghost', 'user_1'),
      ),
    ).rejects.toBeInstanceOf(MessageNotFoundError);

    expect(chatService.deleteEventsFromSeq).not.toHaveBeenCalled();
  });

  it('会话无 ctx 时跳过重置', async () => {
    const { handler, sessionManager } = setup({ hasCtx: false });

    await handler.execute(
      new TruncateConversationCommand('conv_1', 'e_u2', 'user_1'),
    );

    expect(sessionManager.activateContext).not.toHaveBeenCalled();
  });
});
