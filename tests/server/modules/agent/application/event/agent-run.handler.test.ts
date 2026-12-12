import { describe, it, expect, vi } from 'vitest';
import { AgentRunHandler } from '@/server/modules/agent/application/event/agent-run.handler';
import { TurnInitiated } from '@/server/modules/conversation/contracts';
import { RunCompleted, RunStarted } from '@/server/modules/agent/contracts';
import type { AgentRunExecutor } from '@/server/modules/agent/application/service/agent-run-executor';
import type { AgentService } from '@/server/modules/agent/application/service/agent.service';
import type { ConversationEventRepositoryPort } from '@/server/modules/conversation/domain/port/conversation-event.repository.port';
import type { EventBus } from '@nestjs/cqrs';
import type { EnrichedEvent } from '@/shared/types/events';

const event = new TurnInitiated('conv_1', {
  conversationId: 'conv_1',
  turnId: 'evt_user_1',
  runtimeConfig: {} as never,
  workDir: '/tmp/w',
});

const ev = (
  id: string,
  seq: number,
  type: string,
  payload: unknown,
): unknown => ({
  id,
  conversationId: 'conv_1',
  seq,
  type,
  runId: null,
  parentRunId: null,
  payload,
  at: new Date(0),
});

const LOG_EVENTS = [
  ev('evt_ctx', 1, 'context', { content: 'session-context' }),
  ev('evt_user_1', 2, 'user_input', { content: 'hi', files: null }),
];

function setup(
  agentService: Partial<AgentService>,
  opts: { launch?: unknown; events?: unknown[] } = {},
) {
  const eventBus = { publish: vi.fn() } as unknown as EventBus;
  const eventRepo = {
    findByConversationId: vi.fn(async () => opts.events ?? LOG_EVENTS),
  } as unknown as ConversationEventRepositoryPort;
  const handler = new AgentRunHandler(
    {
      launch:
        opts.launch ??
        (() =>
          (async function* (): AsyncGenerator<EnrichedEvent> {
            /* 空 run */
          })()),
    } as unknown as AgentRunExecutor,
    agentService as AgentService,
    eventBus,
    eventRepo,
    { resolveContextSize: () => 128_000 } as never,
  );
  return { handler, eventBus };
}

const agentServiceBase = () => ({
  getSystemPrompt: async () => 'SYS',
  buildToolSet: () => ({}) as never,
});

describe('AgentRunHandler——种子装配 + RunCompleted 恒发布(不留幻影活跃 run)', () => {
  it('buildToolSet 在 RunStarted 前抛错 → 仍发 RunCompleted(conv 侧可清理 startingTurns)', async () => {
    const { handler, eventBus } = setup({
      getSystemPrompt: async () => 'SYS',
      buildToolSet: () => {
        throw new Error('tool cache cold');
      },
    });

    await expect(handler.handle(event)).rejects.toThrow('tool cache cold');
    const published = (eventBus.publish as ReturnType<typeof vi.fn>).mock.calls;
    const completed = published
      .map(([e]) => e)
      .find(e => e instanceof RunCompleted);
    expect(completed).toBeDefined();
    expect(completed!.payload).toMatchObject({
      conversationId: 'conv_1',
      turnId: 'evt_user_1',
    });
    expect(published.filter(([e]) => e instanceof RunStarted)).toHaveLength(0);
  });

  it('正常空 run → RunStarted/RunCompleted 成对;seed 经 eventRepo+assembleSeed 装配,turnId 键', async () => {
    const launch = vi.fn((_params: unknown) =>
      (async function* (): AsyncGenerator<EnrichedEvent> {
        /* 空 run */
      })(),
    );
    const { handler, eventBus } = setup(agentServiceBase(), { launch });

    await handler.handle(event);

    const published = (eventBus.publish as ReturnType<typeof vi.fn>).mock.calls;
    const started = published.find(([e]) => e instanceof RunStarted);
    const completed = published.find(([e]) => e instanceof RunCompleted);
    expect(started).toBeDefined();
    expect(completed).toBeDefined();
    expect(started![0].payload.turnId).toBe('evt_user_1');
    expect(completed![0].payload.turnId).toBe('evt_user_1');

    // 种子:system(SYS) + <today> + context(session-context) + user('hi');base 覆盖前三
    const params = launch.mock.calls[0]![0] as Record<string, any>;
    expect(params.seed[0]).toEqual({ role: 'system', content: 'SYS' });
    expect(params.seed[1]!.content).toMatch(/^<today>.+<\/today>$/);
    expect(params.seed[2]).toEqual({
      role: 'user',
      content: 'session-context',
    });
    expect(params.seed[3]).toEqual({ role: 'user', content: 'hi' });
    expect(params.seedBase).toBe(3);
  });
});
