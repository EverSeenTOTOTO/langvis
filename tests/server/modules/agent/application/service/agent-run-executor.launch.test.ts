import { describe, it, expect, vi } from 'vitest';
import {
  AgentRunExecutor,
  type LaunchParams,
} from '@/server/modules/agent/application/service/agent-run-executor';
import {
  RunLifecycleEnded,
  RunLifecycleStarted,
} from '@/server/modules/agent/contracts';
import { serializeAction } from '@/server/modules/agent/domain/model/react-message';
import { Tool } from '@/server/modules/agent/domain/model/tool.base';
import { ToolSet } from '@/server/modules/agent/domain/model/tool-set.vo';
import { RunConfigVO } from '@/server/modules/agent/domain/model/run-config.vo';
import { ToolIds } from '@/shared/constants';
import type { Logger } from '@/server/utils/logger';
import type { CachePort } from '@/server/modules/agent/domain/port/cache.port';
import type { AuthorizationPort } from '@/server/modules/agent/domain/port/authorization.port';
import type { LlmPort } from '@/server/shared/llm.port';
import type { AgentService } from '@/server/modules/agent/application/service/agent.service';
import type { EnrichedEvent, RunEvent } from '@/shared/types/events';
import type { ToolConfig } from '@/shared/types';
import type { Hook } from '@/server/modules/agent/domain/model/hook';
import { RunContextProjector } from '@/server/modules/agent/application/service/run-context-projector';

/** 无操作 hook：防止 resolveAll 因未注册 token 而抛。 */
class NoopHook implements Hook {
  readonly id = 'noop';
  readonly phase = 'pre-llm' as const;
  apply(): AsyncGenerator<RunEvent, void> {
    return (async function* () {})();
  }
}

class StubResponseUserTool extends Tool<{ delivered: boolean }> {
  readonly id = ToolIds.RESPONSE_USER;
  readonly config = {} as ToolConfig;
  protected readonly logger: Logger = {} as Logger;

  async *call(): AsyncGenerator<RunEvent, { delivered: boolean }, void> {
    yield {
      type: 'tool_progress',
      callId: 'tc_stub',
      data: { status: 'running' },
    };
    return { delivered: true };
  }
}

const responseXml = serializeAction({
  tool: ToolIds.RESPONSE_USER,
  input: { message: 'hello' },
});
const llmMock: Pick<LlmPort, 'chat' | 'chatContent'> = {
  chat: () =>
    (async function* () {
      yield responseXml;
      return responseXml;
    })(),
  chatContent: async () => responseXml,
};
const cacheMock = {} as CachePort;
const authMock = {} as AuthorizationPort;
const agentServiceStub = {
  buildResolvedRunConfig: (
    runtimeConfig: Parameters<AgentService['buildResolvedRunConfig']>[0],
  ) => RunConfigVO.of({ tools: [], runtimeConfig }),
} as unknown as AgentService;

const params: LaunchParams = {
  runId: 'run_exec_test',
  workDir: '/tmp/langvis-test',
  conversationId: 'conv_exec_test',
  runtimeConfig: { model: { modelId: 'test-model' } },
  seed: [],
  seedBase: 0,
  toolSet: ToolSet.of([{ id: ToolIds.RESPONSE_USER, mode: 'inline' }]),
  interactive: true,
};

function makeExecutor() {
  const publishes: unknown[] = [];
  const eventBus = { publish: vi.fn((e: unknown) => publishes.push(e)) };
  const moduleRef = {
    get: (token: unknown) => {
      if (token === ToolIds.RESPONSE_USER) return new StubResponseUserTool();
      return new NoopHook();
    },
    resolve: async (token: unknown) =>
      token === RunContextProjector
        ? {
            project: async (ctx: { messages: unknown[] }) => ({
              messages: ctx.messages,
              tokens: 0,
              total: undefined,
              events: [],
            }),
            afterObservation: async function* () {},
          }
        : new NoopHook(),
  };
  const executor = new AgentRunExecutor(
    eventBus as never,
    llmMock as unknown as LlmPort,
    cacheMock,
    authMock,
    agentServiceStub,
    moduleRef as never,
    { collectConversationFeed: () => null } as never,
  );
  return { executor, publishes };
}

describe('AgentRunExecutor.launch — 生命周期 CQRS + 内存簿记（持久化已迁事件日志）', () => {
  it('launch 发布 RunLifecycleStarted→…→RunLifecycleEnded(finally),终态 status=completed', async () => {
    const { executor, publishes } = makeExecutor();

    const events: EnrichedEvent[] = [];
    for await (const event of executor.launch(params)) {
      events.push(event);
    }

    const started = publishes.find(e => e instanceof RunLifecycleStarted);
    const ended = publishes.find(e => e instanceof RunLifecycleEnded);
    expect(started).toMatchObject({
      payload: {
        conversationId: 'conv_exec_test',
        runId: 'run_exec_test',
      },
    });
    expect(ended).toMatchObject({
      payload: {
        conversationId: 'conv_exec_test',
        runId: 'run_exec_test',
        status: 'completed',
      },
    });
    // 终态事件在流末(final),lifecycle started 首于它
    expect(events.at(-1)!.type).toBe('final');
  });

  it('子 run 透传 parentRunId 进生命周期 payload', async () => {
    const { executor, publishes } = makeExecutor();

    for await (const _ of executor.launch({
      ...params,
      parentSignal: new AbortController().signal,
      parentRunId: 'run_parent',
    })) {
      // drain
    }

    const started = publishes.find(e => e instanceof RunLifecycleStarted);
    const ended = publishes.find(e => e instanceof RunLifecycleEnded);
    expect(started!.payload.parentRunId).toBe('run_parent');
    expect(ended!.payload.parentRunId).toBe('run_parent');
  });

  it('run 结束后 activeRuns 注销——cancel 返回 null', async () => {
    const { executor } = makeExecutor();

    for await (const _ of executor.launch(params)) {
      // drain
    }

    expect(executor.cancel('run_exec_test', 'late')).toBeNull();
  });

  it('round 工件随流 yield(供 CQRS 投影器)但不入 run.eventStream', async () => {
    const { executor } = makeExecutor();
    const gen = executor.launch(params);
    await gen.next(); // start 事件——此刻 run 已登记
    const run = executor.getActiveRun('run_exec_test');
    expect(run).toBeDefined();

    let sawRound = false;
    for (;;) {
      const r = await gen.next();
      if (r.done) break;
      if (r.value.type === 'round') sawRound = true;
    }

    expect(sawRound).toBe(true);
    expect(run!.eventStream.some(e => e.type === 'round')).toBe(false);
    expect(run!.eventStream.at(-1)!.type).toBe('final');
  });
});
