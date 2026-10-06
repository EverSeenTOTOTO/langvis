import { describe, it, expect, vi } from 'vitest';

import { StartChatHandler } from '@/server/modules/conversation/application/command/start-chat.handler';
import type { ChatService } from '@/server/modules/conversation/application/service/chat.service';
import type { SessionManager } from '@/server/modules/conversation/application/service/session-manager';
import type { EventBus } from '@nestjs/cqrs';
import type { WorkspaceService } from '@/server/infrastructure/workspace/workspace.service';
import { StartChatCommand } from '@/server/modules/conversation/contracts';
import { ConversationNotFoundError } from '@/server/modules/conversation/domain/errors';
import { Role } from '@/shared/entities/Message';
import type { Message } from '@/shared/types/entities';
import { StagePlan } from '@/server/shared/context';

const stubEventBus = { publish: vi.fn() } as unknown as EventBus;
const stubWorkspace = {
  readFile: vi.fn().mockResolvedValue(null),
} as unknown as WorkspaceService;
const stubModelRegistry = {
  resolveContextSize: vi.fn().mockReturnValue(128_000),
};

function makeSessionManager(seed: Message[] = []) {
  const ctx = {
    conversationId: 'conv_1',
    messages: seed,
    config: { contextSize: 8000, runtimeConfig: {} },
    stages: new StagePlan(),
  };
  return {
    ctx,
    awaitMaintenance: vi.fn().mockResolvedValue(undefined),
    getCtx: vi.fn(() => ctx),
    sendFrame: vi.fn(),
    hasActiveRuns: vi.fn().mockReturnValue(false),
    enqueueTurn: vi.fn(),
    withConversationLock: (_id: string, fn: () => Promise<unknown>) => fn(),
    markTurnStarting: vi.fn(),
    unmarkTurnStarting: vi.fn(),
  } as unknown as SessionManager & { ctx: typeof ctx };
}

describe('StartChatHandler', () => {
  it('propagates startTurn failure (e.g. NotFound) and does not dispatch', async () => {
    const chatService = {
      startTurn: vi
        .fn()
        .mockRejectedValue(new ConversationNotFoundError('conv_1')),
    } as unknown as ChatService;
    const handler = new StartChatHandler(
      chatService,
      makeSessionManager(),
      stubEventBus,
      stubWorkspace,
      stubModelRegistry as never,
    );

    await expect(
      handler.execute(
        new StartChatCommand(
          'conv_1',
          { role: Role.USER, content: 'hi' },
          'user_1',
        ),
      ),
    ).rejects.toBeInstanceOf(ConversationNotFoundError);

    expect(stubEventBus.publish).not.toHaveBeenCalled();
  });

  it('awaits maintenance, appends user message, projects, dispatches TurnInitiated', async () => {
    const sm = makeSessionManager([
      { id: 'msg_s', role: Role.SYSTEM, content: 'sys' } as Message,
    ]);
    const chatService = {
      startTurn: vi.fn().mockResolvedValue({
        userMessage: { id: 'msg_u', role: 'user', content: 'hi' },
        assistantMessage: { id: 'msg_a', role: 'assistant', content: '' },
        userConfig: { model: { modelId: 'm1' } },
      }),
      resolveWorkDir: vi.fn().mockResolvedValue('/tmp/workdir'),
    } as unknown as ChatService;
    const handler = new StartChatHandler(
      chatService,
      sm,
      stubEventBus,
      stubWorkspace,
      stubModelRegistry as never,
    );

    const result = await handler.execute(
      new StartChatCommand(
        'conv_1',
        { role: Role.USER, content: 'hi' },
        'user_1',
      ),
    );

    expect(sm.awaitMaintenance).toHaveBeenCalledWith('conv_1');
    expect(sm.getCtx).toHaveBeenCalledWith('conv_1');
    // userMessage appended after the barrier
    expect(sm.ctx.messages.map(m => m.id)).toEqual(['msg_s', 'msg_u']);
    expect(stubEventBus.publish).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'turn_initiated',
        aggregateId: 'conv_1',
        payload: expect.objectContaining({
          assistantMessage: expect.objectContaining({ id: 'msg_a' }),
          effectiveHistory: [
            { role: 'system', content: 'sys' },
            { role: 'user', content: 'hi' },
          ],
        }),
      }),
    );
    expect(result).toEqual({ assistantId: 'msg_a' });
  });
});
