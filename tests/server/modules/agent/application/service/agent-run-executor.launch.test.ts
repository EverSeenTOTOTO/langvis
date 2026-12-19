import { describe, it, expect } from 'vitest';
import { AgentRunExecutor } from '@/server/modules/agent/application/service/agent-run-executor';
import { serializeAction } from '@/server/modules/agent/domain/model/react-message';
import { Tool } from '@/server/modules/agent/domain/model/tool.base';
import type { AgentRun } from '@/server/modules/agent/domain/model/agent-run.entity';
import { ToolSet } from '@/server/modules/agent/domain/model/tool-set.vo';
import { RunConfigVO } from '@/server/modules/agent/domain/model/run-config.vo';
import type {
  AgentRunContext,
  LaunchParams,
} from '@/server/modules/agent/domain/port/agent-run-context.port';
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
import { projectContext } from '@/server/shared/context';

/** 无操作 hook:防止 resolveHooks 因未注册 token 而抛。 */
class NoopHook implements Hook {
  readonly id = 'noop';
  review(): AsyncGenerator<RunEvent, void> {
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
      return { content: responseXml, responseId: 'chatcmpl_test' };
    })(),
  chatContent: async () => responseXml,
};
const agentServiceStub = {
  buildResolvedRunConfig: (
    runtimeConfig: Parameters<AgentService['buildResolvedRunConfig']>[0],
  ) => RunConfigVO.of({ tools: [], runtimeConfig }),
} as unknown as AgentService;

const params: LaunchParams = {
  runId: 'job_exec_test',
  workDir: '/tmp/langvis-test',
  conversationId: 'conv_exec_test',
  runtimeConfig: { model: { modelId: 'test-model' } },
  prefix: [],
  events: [],
  toolSet: ToolSet.of([
    { id: ToolIds.RESPONSE_USER, mode: 'inline', kind: 'write' },
  ]),
};

/** 上游挂住不出片,直到调用方 abort(外部取消的窗口)。 */
const hangUntilAbort =
  () =>
  (
    _model: unknown,
    _data: unknown,
    signal: AbortSignal,
  ): AsyncGenerator<never, never, void> =>
    (async function* (): AsyncGenerator<never, never, void> {
      await new Promise<never>((_resolve, reject) => {
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        });
      });
      throw new Error('unreachable: 只经 abort 出口');
    })();

function makeExecutor(upstream: 'ok' | 'fail' | 'hang' = 'ok') {
  const llm: Pick<LlmPort, 'chat' | 'chatContent'> =
    upstream === 'fail'
      ? {
          chat: () =>
            (async function* (): AsyncGenerator<never, never, void> {
              throw new Error('upstream exploded');
            })(),
          chatContent: async () => {
            throw new Error('upstream exploded');
          },
        }
      : upstream === 'hang'
        ? { chat: hangUntilAbort() as never, chatContent: async () => '' }
        : llmMock;
  const moduleRef = {
    get: (token: unknown) =>
      token === ToolIds.RESPONSE_USER
        ? new StubResponseUserTool()
        : new NoopHook(),
    resolve: async (token: unknown) =>
      token === RunContextProjector
        ? {
            project: async (ctx: AgentRunContext) => ({
              messages: projectContext(ctx.log, {
                prefix: ctx.prefix,
                trailer: ctx.trailer,
              }),
              tokens: 0,
              total: undefined,
              events: [],
            }),
          }
        : new NoopHook(),
  };
  return new AgentRunExecutor(
    llm as unknown as LlmPort,
    {} as CachePort,
    {} as AuthorizationPort,
    agentServiceStub,
    moduleRef as never,
    { collectConversationFeed: () => null } as never,
    { resolveContextSize: () => undefined } as never,
  );
}

// 引擎是纯执行面:不发布生命周期、不持久化——以终态事件收尾,由作业运行器消费。
describe('AgentRunExecutor.launch —— 事件流契约(作业运行器消费)', () => {
  it('正常完成:产出带 responseId 的 round 工件,以 final 收尾;结束后不可再取消', async () => {
    const executor = makeExecutor();
    const events: EnrichedEvent[] = [];
    for await (const event of executor.launch(params)) events.push(event);

    const round = events.find(e => e.type === 'round') as {
      responseId?: string;
    };
    expect(round.responseId).toBe('chatcmpl_test');
    expect(events.at(-1)!.type).toBe('final');
    expect(executor.cancel('job_exec_test', 'late')).toBe(false);
  });

  it('上游流异常:以 error 事件收尾(不抛出、不补 final)', async () => {
    const events: EnrichedEvent[] = [];
    for await (const event of makeExecutor('fail').launch(params)) {
      events.push(event);
    }
    expect(events.at(-1)).toMatchObject({
      type: 'error',
      error: 'upstream exploded',
    });
    expect(events.some(e => e.type === 'final')).toBe(false);
  });

  it('外部取消:以 cancelled 事件收尾(终态是流的最后一条),不补 final/error;重复取消被拒', async () => {
    const executor = makeExecutor('hang');
    const gen = executor.launch(params);
    expect((await gen.next()).value?.type).toBe('start');
    expect(executor.cancel('job_exec_test', 'user cancelled')).toBe(true);

    const events: EnrichedEvent[] = [];
    for (;;) {
      const r = await gen.next();
      if (r.done) break;
      events.push(r.value);
    }
    expect(events.at(-1)).toMatchObject({
      type: 'cancelled',
      reason: 'user cancelled',
      runId: 'job_exec_test',
    });
    expect(events.some(e => e.type === 'final' || e.type === 'error')).toBe(
      false,
    );
    expect(executor.cancel('job_exec_test', 'again')).toBe(false);
  });

  it('子 agent 的 HITL 上报：requestId 命中登记 → 子 run；未登记或不带 → 作业自己的 run；释放后回落', async () => {
    const executor = makeExecutor();
    const gen = executor.launch(params);
    await gen.next();
    const parent = executor.getActiveRun('job_exec_test')!;
    const child = {} as AgentRun;

    executor.registerEscalation('tc_1#run_child', child);
    expect(executor.resolveInputTarget('job_exec_test', 'tc_1#run_child')).toBe(
      child,
    );
    // 登记按 requestId 全局可寻：换了作业 id 也找得到（控制面按父作业路由后再按 requestId 落到子 run）
    expect(executor.resolveInputTarget('job_other', 'tc_1#run_child')).toBe(
      child,
    );
    expect(executor.resolveInputTarget('job_exec_test', 'tc_1#gone')).toBe(
      parent,
    );
    expect(executor.resolveInputTarget('job_exec_test')).toBe(parent);

    executor.releaseEscalation('tc_1#run_child');
    expect(executor.resolveInputTarget('job_exec_test', 'tc_1#run_child')).toBe(
      parent,
    );
    for (;;) {
      const r = await gen.next();
      if (r.done) break;
    }
  });

  it('round 工件随流产出但不进 AgentRun 内存事件流', async () => {
    const executor = makeExecutor();
    const gen = executor.launch(params);
    await gen.next();
    const run = executor.getActiveRun('job_exec_test')!;

    let sawRound = false;
    for (;;) {
      const r = await gen.next();
      if (r.done) break;
      if (r.value.type === 'round') sawRound = true;
    }
    expect(sawRound).toBe(true);
    expect(run.eventStream.some(e => e.type === 'round')).toBe(false);
  });
});
