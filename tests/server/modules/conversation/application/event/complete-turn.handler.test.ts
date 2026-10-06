import { describe, it, expect, vi } from 'vitest';
import { CompleteTurnHandler } from '@/server/modules/conversation/application/event/complete-turn.handler';
import type { SessionManager } from '@/server/modules/conversation/application/service/session-manager';
import type { ChatService } from '@/server/modules/conversation/application/service/chat.service';
import type { RunMessageProjector } from '@/server/modules/conversation/application/service/run-message-projector';
import { RunCompleted } from '@/server/modules/agent/contracts';
import type { EventBus } from '@nestjs/cqrs';
import type { EnrichedEvent } from '@/shared/types/events';
import type { Message } from '@/shared/types/entities';
import { StagePlan } from '@/server/shared/context';

function ev(p: { type: string } & Record<string, unknown>): EnrichedEvent {
  return { runId: 'run_1', seq: 0, at: 0, ...p } as EnrichedEvent;
}

const assistantMsg = {
  id: 'msg_1',
  role: 'assistant',
  content: 'answer',
} as Message;

function makeCtx() {
  return {
    conversationId: 'conv_1',
    messages: [],
    config: { contextSize: 4096, runtimeConfig: {} },
    stages: new StagePlan(),
  };
}

function makeProjector() {
  return {
    drain: vi.fn().mockResolvedValue(undefined),
  } as unknown as RunMessageProjector & {
    drain: ReturnType<typeof vi.fn>;
  };
}

const stubModelRegistry = { resolveContextSize: () => 128_000 };

function setup(
  eventStream: EnrichedEvent[] | undefined,
  persistResult: Message | null = assistantMsg,
) {
  const ctx = makeCtx();
  const sessionManager = {
    awaitMaintenance: vi.fn().mockResolvedValue(undefined),
    getRunEvents: vi.fn().mockReturnValue(eventStream),
    getFinalContent: vi.fn().mockReturnValue('answer'),
    getCtx: vi.fn(() => ctx),
    upsertContextRow: vi.fn(),
    flushRunView: vi.fn(),
    sendFrame: vi.fn().mockReturnValue(true),
    beginMaintenance: vi.fn(),
    endMaintenance: vi.fn(),
    finalizeRun: vi.fn(),
    withConversationLock: (_id: string, fn: () => Promise<unknown>) => fn(),
    markTurnStarting: vi.fn(),
    unmarkTurnStarting: vi.fn(),
  } as unknown as SessionManager & {
    upsertContextRow: ReturnType<typeof vi.fn>;
  };
  const chatService = {
    persistAssistantContent: vi.fn().mockResolvedValue(persistResult),
  } as unknown as ChatService & {
    persistAssistantContent: ReturnType<typeof vi.fn>;
  };
  const eventBus = { publish: vi.fn() } as unknown as EventBus;
  const projector = makeProjector();
  const handler = new CompleteTurnHandler(
    sessionManager,
    chatService,
    projector,
    eventBus,
    stubModelRegistry as never,
  );
  return { handler, sessionManager, chatService, projector, ctx };
}

describe('CompleteTurnHandler — turn-end 触发适配器（线性屏障）', () => {
  const conversationId = 'conv_1';
  const messageId = 'msg_1';
  const event = {
    payload: { conversationId, messageId, agentRunId: 'run_1' },
  } as RunCompleted;

  it('有事件流：drain 屏障 → persist → upsert 刷新占位行 + flushRunView + begin/end 维护 + finalize', async () => {
    const { handler, sessionManager, chatService, projector } = setup([
      ev({ type: 'start' }),
      ev({ type: 'final' }),
    ]);

    await handler.handle(event);

    expect(chatService.persistAssistantContent).toHaveBeenCalledWith(
      messageId,
      'answer',
    );
    expect(sessionManager.upsertContextRow).toHaveBeenCalledWith(
      conversationId,
      assistantMsg,
    );
    expect(sessionManager.flushRunView).toHaveBeenCalledWith(
      conversationId,
      messageId,
    );
    // usage 帧由 turn-end 的 usage transform 发（此处 ctx 为空 plan，故无 usage 帧）；
    // handler 本身不再直接发 usage 帧。
    expect(sessionManager.beginMaintenance).toHaveBeenCalledWith(
      conversationId,
    );
    expect(sessionManager.endMaintenance).toHaveBeenCalledWith(conversationId);
    expect(sessionManager.finalizeRun).toHaveBeenCalledWith(
      conversationId,
      messageId,
    );
    // drain 先于 persist（turn-end 策略读到完整轮次日志）
    expect(projector.drain.mock.invocationCallOrder[0]).toBeLessThan(
      chatService.persistAssistantContent.mock.invocationCallOrder[0],
    );
  });

  it('persist 返回 null：不 upsert，但仍 flush/usage/finalize', async () => {
    const { handler, sessionManager } = setup([ev({ type: 'final' })], null);

    await handler.handle(event);

    expect(sessionManager.upsertContextRow).not.toHaveBeenCalled();
    expect(sessionManager.flushRunView).toHaveBeenCalled();
    expect(sessionManager.finalizeRun).toHaveBeenCalledWith(
      conversationId,
      messageId,
    );
  });

  it('无事件流：只 finalize + drain（early-return 路径也等投影队列），不 persist/flush/发帧', async () => {
    const { handler, sessionManager, chatService, projector } =
      setup(undefined);

    await handler.handle(event);

    expect(projector.drain).toHaveBeenCalledWith(conversationId);
    expect(chatService.persistAssistantContent).not.toHaveBeenCalled();
    expect(sessionManager.flushRunView).not.toHaveBeenCalled();
    expect(sessionManager.sendFrame).not.toHaveBeenCalled();
    expect(sessionManager.finalizeRun).toHaveBeenCalledWith(
      conversationId,
      messageId,
    );
  });

  it('persist 抛错时仍 end 维护 + finalize（catch 兜底，不漏 run，不 reject）', async () => {
    const sessionManager = {
      awaitMaintenance: vi.fn().mockResolvedValue(undefined),
      getRunEvents: vi.fn().mockReturnValue([ev({ type: 'final' })]),
      getFinalContent: vi.fn().mockReturnValue('answer'),
      getCtx: vi.fn(() => makeCtx()),
      upsertContextRow: vi.fn(),
      flushRunView: vi.fn(),
      sendFrame: vi.fn(),
      beginMaintenance: vi.fn(),
      endMaintenance: vi.fn(),
      finalizeRun: vi.fn(),
    } as unknown as SessionManager;
    const chatService = {
      persistAssistantContent: vi.fn().mockRejectedValue(new Error('boom')),
    } as unknown as ChatService;
    const handler = new CompleteTurnHandler(
      sessionManager,
      chatService,
      makeProjector(),
      { publish: vi.fn() } as unknown as EventBus,
      stubModelRegistry as never,
    );

    await expect(handler.handle(event)).resolves.toBeUndefined();
    expect(sessionManager.endMaintenance).toHaveBeenCalledWith(conversationId);
    expect(sessionManager.finalizeRun).toHaveBeenCalledWith(
      conversationId,
      messageId,
    );
  });

  it('getCtx 抛错（session 无 ctx）仍 finalize——不留幻影活跃 run', async () => {
    const sessionManager = {
      awaitMaintenance: vi.fn().mockResolvedValue(undefined),
      getRunEvents: vi.fn().mockReturnValue([ev({ type: 'final' })]),
      getFinalContent: vi.fn().mockReturnValue('answer'),
      getCtx: vi.fn(() => {
        throw new Error('ConversationContext: conv_1 not activated');
      }),
      flushRunView: vi.fn(),
      sendFrame: vi.fn(),
      beginMaintenance: vi.fn(),
      endMaintenance: vi.fn(),
      finalizeRun: vi.fn(),
      withConversationLock: (_id: string, fn: () => Promise<unknown>) => fn(),
    } as unknown as SessionManager;
    const handler = new CompleteTurnHandler(
      sessionManager,
      { persistAssistantContent: vi.fn() } as unknown as ChatService,
      makeProjector(),
      { publish: vi.fn() } as unknown as EventBus,
      stubModelRegistry as never,
    );

    await expect(handler.handle(event)).resolves.toBeUndefined();
    // 维护段未进入，但收尾恒执行——activeRuns/startingTurns 不卡死
    expect(sessionManager.beginMaintenance).not.toHaveBeenCalled();
    expect(sessionManager.finalizeRun).toHaveBeenCalledWith(
      conversationId,
      messageId,
    );
  });
});
