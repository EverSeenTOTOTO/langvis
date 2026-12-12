import { describe, it, expect, vi, beforeEach } from 'vitest';
import { CompleteTurnHandler } from '@/server/modules/conversation/application/event/complete-turn.handler';
import type { SessionManager } from '@/server/modules/conversation/application/service/session-manager';
import type { ChatService } from '@/server/modules/conversation/application/service/chat.service';
import type { RunMessageProjector } from '@/server/modules/conversation/application/service/run-message-projector';
import { RunCompleted } from '@/server/modules/agent/contracts';
import type { EventBus } from '@nestjs/cqrs';
import { StagePlan } from '@/server/shared/context';
import type { ConversationEvent } from '@/shared/types/conversation-event';

const event = {
  payload: {
    conversationId: 'conv_1',
    turnId: 'evt_turn_1',
    agentRunId: 'run_1',
  },
} as RunCompleted;

const ctx = {
  conversationId: 'conv_1',
  events: [] as ConversationEvent[],
  runtimeConfig: {},
  stages: new StagePlan(),
};

function makeProjector() {
  return {
    drain: vi.fn().mockResolvedValue(undefined),
  } as unknown as RunMessageProjector & { drain: ReturnType<typeof vi.fn> };
}

function setup() {
  const sessionManager = {
    awaitMaintenance: vi.fn().mockResolvedValue(undefined),
    getCtx: vi.fn(() => ctx),
    beginMaintenance: vi.fn(),
    endMaintenance: vi.fn(),
    flushRunView: vi.fn(),
    sendFrame: vi.fn().mockReturnValue(true),
    finalizeRun: vi.fn(),
    withConversationLock: (_id: string, fn: () => Promise<unknown>) => fn(),
    dequeueTurn: vi.fn().mockReturnValue(undefined),
    markTurnStarting: vi.fn(),
    unmarkTurnStarting: vi.fn(),
  } as unknown as SessionManager;
  const chatService = {
    getConversationEvents: vi.fn().mockResolvedValue([]),
    resolveConversationWorkspace: vi.fn().mockResolvedValue('/tmp/w'),
  } as unknown as ChatService;
  const eventBus = { publish: vi.fn() } as unknown as EventBus;
  const projector = makeProjector();
  const handler = new CompleteTurnHandler(
    sessionManager,
    chatService,
    projector,
    eventBus,
  );
  return { handler, sessionManager, chatService, projector, eventBus };
}

describe('CompleteTurnHandler — turn-end 编排（终稿即事件,无持久化仪式）', () => {
  beforeEach(() => vi.clearAllMocks());

  it('drain 屏障 → flushRunView(turnId) → turn-end stages → finalize', async () => {
    const { handler, sessionManager, projector } = setup();

    await handler.handle(event);

    expect(projector.drain).toHaveBeenCalledWith('conv_1');
    expect(sessionManager.flushRunView).toHaveBeenCalledWith(
      'conv_1',
      'evt_turn_1',
    );
    expect(sessionManager.beginMaintenance).toHaveBeenCalledWith('conv_1');
    expect(sessionManager.endMaintenance).toHaveBeenCalledWith('conv_1');
    expect(sessionManager.finalizeRun).toHaveBeenCalledWith(
      'conv_1',
      'evt_turn_1',
    );
  });

  it('getCtx 抛错（session 无 ctx）仍 finalize + 双 drain——不留幻影活跃 run', async () => {
    const { handler, sessionManager, projector } = setup();
    (sessionManager.getCtx as any).mockImplementation(() => {
      throw new Error('ConversationContext: conv_1 not activated');
    });

    await expect(handler.handle(event)).resolves.toBeUndefined();

    expect(sessionManager.beginMaintenance).not.toHaveBeenCalled();
    expect(projector.drain).toHaveBeenCalledTimes(2);
    expect(sessionManager.finalizeRun).toHaveBeenCalledWith(
      'conv_1',
      'evt_turn_1',
    );
  });

  it('drainQueuedTurn:出队 turn 补 ctx 镜像并发布 TurnInitiated(turnId 键)', async () => {
    const { handler, sessionManager, chatService, eventBus } = setup();
    (sessionManager.dequeueTurn as any).mockReturnValue('evt_turn_2');
    const queuedEvent = {
      id: 'evt_turn_2',
      conversationId: 'conv_1',
      seq: 10,
      type: 'user_input',
      runId: null,
      parentRunId: null,
      payload: { content: 'next' },
      at: new Date(0),
    } as ConversationEvent;
    (chatService.getConversationEvents as any).mockResolvedValue([queuedEvent]);

    await handler.handle(event);

    expect(ctx.events.map(e => e.id)).toContain('evt_turn_2');
    expect(sessionManager.markTurnStarting).toHaveBeenCalledWith(
      'conv_1',
      'evt_turn_2',
    );
    expect(eventBus.publish).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'turn_initiated',
        payload: expect.objectContaining({
          conversationId: 'conv_1',
          turnId: 'evt_turn_2',
          workDir: '/tmp/w',
        }),
      }),
    );
  });

  it('出队的 turn 事件缺失 → 告警不发布(队列已消耗,该 turn 需人工重发)', async () => {
    const { handler, sessionManager, eventBus } = setup();
    (sessionManager.dequeueTurn as any).mockReturnValue('evt_ghost');
    const { getConversationEvents } = setup().chatService;
    void getConversationEvents;

    await handler.handle(event);

    expect(eventBus.publish).not.toHaveBeenCalled();
  });
});
