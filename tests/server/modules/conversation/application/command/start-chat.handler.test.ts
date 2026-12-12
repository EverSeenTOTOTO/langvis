import { describe, it, expect, vi, beforeEach } from 'vitest';

import { StartChatHandler } from '@/server/modules/conversation/application/command/start-chat.handler';
import type { ChatService } from '@/server/modules/conversation/application/service/chat.service';
import type { SessionManager } from '@/server/modules/conversation/application/service/session-manager';
import type { EventBus } from '@nestjs/cqrs';
import { StartChatCommand } from '@/server/modules/conversation/contracts';
import { ConversationNotFoundError } from '@/server/modules/conversation/domain/errors';
import { Role } from '@/shared/types/entities';
import { StagePlan } from '@/server/shared/context';
import type { ConversationEvent } from '@/shared/types/conversation-event';

const stubEventBus = { publish: vi.fn() } as unknown as EventBus;

const turnEvent = {
  id: 'evt_turn_1',
  conversationId: 'conv_1',
  seq: 9,
  type: 'user_input',
  runId: null,
  parentRunId: null,
  payload: { content: 'hi', files: null },
  at: new Date(0),
} as ConversationEvent;

function makeSessionManager(seed: ConversationEvent[] = []) {
  const ctx = {
    conversationId: 'conv_1',
    events: seed,
    runtimeConfig: {},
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
  beforeEach(() => {
    (stubEventBus.publish as ReturnType<typeof vi.fn>).mockClear();
  });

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

  it('awaits maintenance, mirrors turn event into ctx, dispatches TurnInitiated (turnId 键,无历史拷贝)', async () => {
    const sm = makeSessionManager();
    const chatService = {
      startTurn: vi.fn().mockResolvedValue({
        turnId: 'evt_turn_1',
        turnEvent,
        userConfig: { model: { modelId: 'm1' } },
        workDir: '/tmp/workdir',
      }),
    } as unknown as ChatService;
    const handler = new StartChatHandler(chatService, sm, stubEventBus);

    const result = await handler.execute(
      new StartChatCommand(
        'conv_1',
        { role: Role.USER, content: 'hi' },
        'user_1',
      ),
    );

    expect(sm.awaitMaintenance).toHaveBeenCalledWith('conv_1');
    expect(sm.getCtx).toHaveBeenCalledWith('conv_1');
    expect(sm.ctx.events.map(e => e.id)).toEqual(['evt_turn_1']);
    expect(sm.markTurnStarting).toHaveBeenCalledWith('conv_1', 'evt_turn_1');
    expect(stubEventBus.publish).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'turn_initiated',
        aggregateId: 'conv_1',
        payload: {
          conversationId: 'conv_1',
          turnId: 'evt_turn_1',
          runtimeConfig: {},
          workDir: '/tmp/workdir',
        },
      }),
    );
    expect(result).toEqual({ assistantId: 'evt_turn_1' });
  });

  it('steering:活跃 run 期间持久化 + 排队,发 queued 帧(assistantMessageId=turnId)', async () => {
    const sm = makeSessionManager();
    (sm.hasActiveRuns as any).mockReturnValue(true);
    const chatService = {
      startTurn: vi.fn().mockResolvedValue({
        turnId: 'evt_turn_1',
        turnEvent,
        userConfig: {},
        workDir: '/tmp/workdir',
      }),
    } as unknown as ChatService;
    const handler = new StartChatHandler(chatService, sm, stubEventBus);

    const result = await handler.execute(
      new StartChatCommand(
        'conv_1',
        { role: Role.USER, content: 'hi' },
        'user_1',
      ),
    );

    expect(sm.enqueueTurn).toHaveBeenCalledWith('conv_1', 'evt_turn_1');
    expect(sm.sendFrame).toHaveBeenCalledWith('conv_1', {
      type: 'queued',
      content: 'hi',
      assistantMessageId: 'evt_turn_1',
    });
    expect(stubEventBus.publish).not.toHaveBeenCalled();
    expect(result).toEqual({ assistantId: 'evt_turn_1' });
  });
});
