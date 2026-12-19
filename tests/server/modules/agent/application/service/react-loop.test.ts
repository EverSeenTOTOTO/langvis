import { describe, it, expect, vi } from 'vitest';

import {
  parseResponse,
  serializeAction,
} from '@/server/modules/agent/domain/model/react-message';
import { runReactLoop } from '@/server/modules/agent/application/service/react-loop';
import { AgentRun } from '@/server/modules/agent/domain/model/agent-run.entity';
import { RunConfigVO } from '@/server/modules/agent/domain/model/run-config.vo';
import {
  StopLoop,
  type HookContext,
} from '@/server/modules/agent/domain/model/hook';
import {
  LoopGuards,
  type Hook,
} from '@/server/modules/agent/domain/model/hook';
import { CumulativeBudgetHook } from '@/server/modules/agent/application/hooks/cumulative-budget-hook';
import { StuckHook } from '@/server/modules/agent/application/hooks/stuck-hook';
import { MaxIterationsHook } from '@/server/modules/agent/application/hooks/max-iterations-hook';
import { RunContextProjector } from '@/server/modules/agent/application/service/run-context-projector';
import { ToolOutputPipeline } from '@/server/modules/agent/domain/model/tool-output-pipeline';
import { contextBudget } from '@/server/shared/context/budget';
import { ToolSet } from '@/server/modules/agent/domain/model/tool-set.vo';
import { ToolNotFoundError } from '@/server/modules/agent/domain/errors';
import { ModelRegistryService } from '@/server/infrastructure/model-registry/model-registry.service';
import { ToolIds } from '@/shared/constants';
import type {
  LlmChatResult,
  LlmPort,
  LlmStreamChunk,
} from '@/server/shared/llm.port';
import type {
  AgentRunContext,
  ToolExecutor,
  ToolRunResult,
} from '@/server/modules/agent/domain/port/agent-run-context.port';
import { noopTelemetry } from '@/server/shared/run-telemetry';
import type { CachePort } from '@/server/modules/agent/domain/port/cache.port';
import type { AuthorizationPort } from '@/server/modules/agent/domain/port/authorization.port';
import type { RunEvent } from '@/shared/types/events';
import type { LlmMessage } from '@/shared/types/entities';

// ─── parseResponse ──────────────────────────────────────────────────────────

describe('parseResponse', () => {
  it('parses a clean XML tool call', () => {
    expect(
      parseResponse(
        '<tool_call><tool>datetime_get</tool><input></input></tool_call>',
      ),
    ).toEqual([{ tool: 'datetime_get', input: {} }]);
  });

  it('parses a fenced ```xml block', () => {
    expect(
      parseResponse(
        '```xml\n<tool_call><tool>datetime_get</tool><input></input></tool_call>\n```',
      ),
    ).toEqual([{ tool: 'datetime_get', input: {} }]);
  });

  it('preserves params (thought 字段已随原生思维链移除)', () => {
    expect(
      parseResponse(
        '<tool_call><tool>book</tool><input><id>f4</id><pax>Bob</pax></input></tool_call>',
      ),
    ).toEqual([{ tool: 'book', input: { id: 'f4', pax: 'Bob' } }]);
  });

  it('takes quotes / backslashes in values literally (no escaping needed)', () => {
    const parsed = parseResponse(
      '<tool_call><tool>response_user</tool><input><message>He said "hi" \\d</message></input></tool_call>',
    )[0]!;
    expect((parsed.input as { message: string }).message).toBe(
      'He said "hi" \\d',
    );
  });

  it('decodes XML entities & CDATA in values', () => {
    const parsed = parseResponse(
      '<tool_call><tool>bash</tool><input><command><![CDATA[a < b && c > d]]></command></input></tool_call>',
    )[0]!;
    expect((parsed.input as { command: string }).command).toBe(
      'a < b && c > d',
    );
  });

  // Regression: thinking models leak <think>…</think> / leading prose before the tool call.
  it('tolerates <think> remnants and prose before the tool call', () => {
    const parsed = parseResponse(
      'me.<think>reasoning…</think><tool_call><tool>response_user</tool><input><message>hi</message></input></tool_call>',
    )[0]!;
    expect(parsed.tool).toBe('response_user');
    expect((parsed.input as { message: string }).message).toBe('hi');
  });

  it('throws when there is no tool call', () => {
    expect(() => parseResponse('just prose, no tags here')).toThrow();
  });

  it('缺 <input> 视作零参调用（无参工具的自然写法），缺 <tool> 仍报错', () => {
    expect(
      parseResponse('<tool_call><tool>datetime_get</tool></tool_call>'),
    ).toEqual([{ tool: 'datetime_get', input: {} }]);
    expect(() =>
      parseResponse('<tool_call><input><x>1</x></input></tool_call>'),
    ).toThrow();
  });

  it('多 <tool_call> 块 → 动作数组（并发批）', () => {
    const parsed = parseResponse(
      '<tool_call><tool>web_fetch</tool><input><url>a</url></input></tool_call>\n<tool_call><tool>document_search</tool><input><query>q</query></input></tool_call>',
    );
    expect(parsed).toHaveLength(2);
    expect(parsed[0]).toEqual({
      thought: undefined,
      tool: 'web_fetch',
      input: { url: 'a' },
    });
    expect(parsed[1]).toEqual({
      thought: undefined,
      tool: 'document_search',
      input: { query: 'q' },
    });
  });

  it('控制流工具混入多块响应 → parse error', () => {
    expect(() =>
      parseResponse(
        '<tool_call><tool>web_fetch</tool><input><url>a</url></input></tool_call>\n<tool_call><tool>response_user</tool><input><message>hi</message></input></tool_call>',
      ),
    ).toThrow(/control-flow/);
    expect(() =>
      parseResponse(
        '<tool_call><tool>response_user</tool><input><message>hi</message></input></tool_call>',
      ),
    ).not.toThrow();
  });

  it('call_subagents 是控制流工具：所有子任务必须放进同一次调用，也不能与其它工具同批', () => {
    const spawn = (brief: string) =>
      `<tool_call><tool>call_subagents</tool><input><children><brief>${brief}</brief></children></input></tool_call>`;
    expect(() => parseResponse(`${spawn('a')}\n${spawn('b')}`)).toThrow(
      /control-flow/,
    );
    expect(() =>
      parseResponse(
        `${spawn('a')}\n<tool_call><tool>web_fetch</tool><input><url>x</url></input></tool_call>`,
      ),
    ).toThrow(/control-flow/);
    expect(() => parseResponse(spawn('a'))).not.toThrow();
  });

  it('无 tool_call 包裹的裸 tool/input 仍按单动作解析（legacy 兼容）', () => {
    expect(parseResponse('<tool>x</tool><input><a>1</a></input>')).toEqual([
      { tool: 'x', input: { a: 1 } },
    ]);
  });
});

// ─── runReactLoop harness ───────────────────────────────────────────────────

/** Canned text the summary-stub LLM returns for any compaction/process-summary fold. */
const SUMMARY_STUB = '<summarized turn>';

/** Build a single ReAct tool-call XML string the scripted LLM will "reply" with. */
const call = (tool: string, input: Record<string, unknown> = {}): string =>
  serializeAction({ tool, input });

const responseUser = (message: string): string =>
  call(ToolIds.RESPONSE_USER, { message });

interface ToolHandlerResult {
  output?: unknown;
  error?: string;
  digest?: Record<string, string | number | boolean>;
}
type ToolHandler = (
  toolName: string,
  args: Record<string, unknown>,
) => ToolHandlerResult;

interface ScriptedLlm {
  llm: LlmPort;
  /** One entry per `chat` call, snapshotting the messages sent that turn. */
  calls: { messages: LlmMessage[] }[];
}

/** Fake `LlmPort` that replays a scripted list of response strings, one per call（chat 流式单块返回）. */
/** Scripted 回复：每个元素可拆多分片（正文 string / 原生思维链 {reasoning}）。 */
function scriptedLlm(responses: Array<string | LlmStreamChunk[]>): ScriptedLlm {
  let i = 0;
  const calls: { messages: LlmMessage[] }[] = [];
  const chat = vi.fn(
    (
      _modelId: unknown,
      data: { messages?: LlmMessage[] },
    ): AsyncGenerator<LlmStreamChunk, LlmChatResult, void> => {
      calls.push({ messages: data.messages ?? [] });
      if (i >= responses.length) throw new Error('script exhausted');
      const body = responses[i++] ?? '';
      const chunks = Array.isArray(body) ? body : [body];
      return (async function* () {
        let content = '';
        for (const c of chunks) {
          yield c;
          if (typeof c === 'string') content += c;
        }
        return { content, responseId: 'chatcmpl_test' };
      })();
    },
  );
  const llm = {
    chat,
    embed: vi.fn(),
    tts: vi.fn(),
    stt: vi.fn(),
  } as unknown as LlmPort;
  return { llm, calls };
}

// Deterministic `LlmProvider` at `LLM_PORT` so the fold's `Summarizer` (resolved per
// fold) never hits a real model nor consumes scripted responses; has `getDefaultModel`.
function summaryStubLlm(): LlmPort {
  return {
    chatContent: vi.fn(async () => SUMMARY_STUB),
    chat: vi.fn(),
    embed: vi.fn(),
    tts: vi.fn(),
    stt: vi.fn(),
    getDefaultModel: vi.fn(() => undefined),
  } as unknown as LlmPort;
}

function makeMockCache(): CachePort {
  return {
    offload: vi.fn(async (_id: string, _value: unknown) => ({
      $cached: 'fc_test',
      $size: 0,
      $preview: '',
    })),
  };
}

function noopAuth(): AuthorizationPort {
  return {
    ensureApproved: async function* () {
      /* test 不验证授权 */
    },
  };
}

// Fake `ToolExecutor` mirroring `ToolCall` event shapes + observation semantics: yields
// `tool_call` then `tool_result`/`tool_error`; a throwing handler fails before any event.
function fakeExecuteTool(handler: ToolHandler): ToolExecutor {
  let counter = 0;
  return (toolName, args) => {
    const callId = `tc_${++counter}`;
    return (async function* generate(): AsyncGenerator<
      RunEvent,
      ToolRunResult,
      void
    > {
      const res = handler(toolName, args); // may throw → propagates before `tool_call`
      yield { type: 'tool_call', callId, toolName, toolArgs: args };
      if (res.error) {
        yield { type: 'tool_error', callId, toolName, error: res.error };
        return {
          status: 'failed',
          observation: `Error executing tool "${toolName}": ${res.error}`,
          digest: { failed: true },
        };
      }
      const { output } = res;
      yield { type: 'tool_result', callId, toolName, output };
      return {
        status: 'completed',
        observation:
          typeof output === 'string' ? output : JSON.stringify(output),
        output,
        ...(res.digest && { digest: res.digest }),
      };
    })();
  };
}

interface BuildCtxOptions {
  responses: Array<string | LlmStreamChunk[]>;
  handler: ToolHandler;
  seed?: LlmMessage[];
  controller?: AbortController;
  hooks?: LoopGuards;
  projector?: RunContextProjector;
  toolSet?: ToolSet;
}
interface BuiltCtx {
  ctx: AgentRunContext;
  run: AgentRun;
  calls: { messages: LlmMessage[] }[];
  runTool: ToolExecutor;
}

// hooks 依赖 mock（原容器注册语义）：contextSize 大值抑制 mid-loop 压缩。
// 直接构造真实 hook 链（依赖经构造注入）。
const providerServiceMock = {
  resolveContextSize: () => 128_000,
  resolveChatModel: () => ({ id: undefined, contextSize: 128_000 }),
} as unknown as ModelRegistryService;
const buildHooks = () => [
  new CumulativeBudgetHook(),
  new StuckHook(),
  new MaxIterationsHook(),
];
// 投影器解析已加载资源要用的两个服务；这些用例不加载资源，给空实现即可。
const resourceStubs = {
  toolService: { resolve: () => undefined },
  skillService: {
    getAllSkillInfo: async () => [],
    getSkillContent: async () => undefined,
  },
};
const buildProjector = () =>
  new RunContextProjector(
    providerServiceMock as never,
    summaryStubLlm(),
    makeMockCache(),
    resourceStubs.toolService as never,
    resourceStubs.skillService as never,
  );

// Assemble a real `AgentRunContext` (real `AgentRun`/`RunConfigVO`) with scripted LLM,
// faked tool path — enough to drive the real `runReactLoop`.
function buildCtx(opts: BuildCtxOptions): BuiltCtx {
  const { llm, calls } = scriptedLlm(opts.responses);
  const config = RunConfigVO.of({
    tools: [],
    runtimeConfig: {
      model: {},
      context: { threshold: 0.8 },
    },
  });
  const run = new AgentRun('run_1', config);
  const seed = opts.seed ?? [{ role: 'user', content: 'do the task' }];
  const ctx: AgentRunContext = {
    run,
    config,
    runId: run.runId,
    workDir: '/tmp/workdir',
    conversationId: 'conv_1',
    signal: opts.controller?.signal ?? run.signal,
    usagePool: { consumed: 0 },
    llm,
    cache: makeMockCache(),
    auth: noopAuth(),
    prefix: seed,
    log: [],
    projected: [],
    telemetry: noopTelemetry,
    hooks: opts.hooks ?? new LoopGuards(buildHooks()),
    projector: opts.projector ?? buildProjector(),
    pipeline: new ToolOutputPipeline(
      makeMockCache(),
      contextBudget(32_000, null),
    ),
    toolSet: opts.toolSet,
  };
  return { ctx, run, calls, runTool: fakeExecuteTool(opts.handler) };
}

async function collect(gen: AsyncGenerator<RunEvent>): Promise<RunEvent[]> {
  const events: RunEvent[] = [];
  for await (const event of gen) events.push(event);
  return events;
}

const okHandler: ToolHandler = (name, _args) => ({ output: `${name}_result` });

// ─── runReactLoop scenarios ─────────────────────────────────────────────────

describe('runReactLoop', () => {
  describe('HappyPath', () => {
    it('runs one tool then response_user to completion without throwing', async () => {
      const { ctx, calls, runTool } = buildCtx({
        responses: [call('t1', { a: 1 }), responseUser('done')],
        handler: okHandler,
      });

      const events = await collect(runReactLoop(ctx, runTool));
      const types = events.map(e => e.type);

      expect(types).toContain('tool_call');
      expect(types).toContain('tool_result');
      const t1 = events.find(
        e =>
          e.type === 'tool_call' &&
          (e as { toolName: string }).toolName === 't1',
      ) as { toolArgs: Record<string, unknown> };
      expect(t1.toolArgs).toEqual({ a: 1 });
      expect(calls).toHaveLength(2);
    });

    it('a direct response_user (single action) terminates with no process_summary', async () => {
      const { ctx, calls, runTool } = buildCtx({
        responses: [responseUser('hi')],
        handler: okHandler,
      });

      const events = await collect(runReactLoop(ctx, runTool));
      const types = events.map(e => e.type);

      // text_chunk 现由 react-loop 流式（splitter）先于 tool_call 发出；round 随 assistant 定稿发出
      expect(types).toEqual([
        'text_chunk',
        'round',
        'tool_call',
        'tool_result',
      ]);
      expect(types).not.toContain('process_summary');
      expect(types).not.toContain('loop_usage');
      expect(calls).toHaveLength(1);
    });

    it('a multi-step run (2 tools then response_user) terminates cleanly', async () => {
      const { ctx, calls, runTool } = buildCtx({
        responses: [call('t1'), call('t2'), responseUser('done')],
        handler: okHandler,
      });

      const events = await collect(runReactLoop(ctx, runTool));

      expect(events.filter(e => e.type === 'tool_call')).toHaveLength(3);
      expect(events.filter(e => e.type === 'loop_usage')).toHaveLength(2);
      expect(calls).toHaveLength(3);
    });
  });

  describe('ToolArgsForwarded', () => {
    it('passes the parsed input through to the tool executor', async () => {
      let received: Record<string, unknown> = {};
      const { ctx, runTool } = buildCtx({
        responses: [
          call('t1', { key: 'value', count: 42 }),
          responseUser('ok'),
        ],
        handler: (name, args) => {
          if (name === 't1') received = args;
          return { output: 'ok' };
        },
      });

      await collect(runReactLoop(ctx, runTool));

      expect(received).toEqual({ key: 'value', count: 42 });
    });
  });

  describe('NativeReasoning', () => {
    it('reasoning 分片直发 thought 事件，不混入 content/信封', async () => {
      const { ctx, runTool } = buildCtx({
        responses: [
          [
            { reasoning: '思考第' },
            { reasoning: '一部分' },
            call('t1'),
          ] as LlmStreamChunk[],
          responseUser('done'),
        ],
        handler: okHandler,
      });

      const events = await collect(runReactLoop(ctx, runTool));
      const thoughts = events.filter(e => e.type === 'thought') as Extract<
        RunEvent,
        { type: 'thought' }
      >[];

      expect(thoughts.map(t => t.content)).toEqual(['思考第', '一部分']);
      // 信封解析不受污染：t1 正常执行、assistant 报文只含 tool_call
      expect(events.some(e => e.type === 'tool_call')).toBe(true);
      const round = ctx.log.find(e => e.type === 'assistant_output') as
        | { payload: { content: string } }
        | undefined;
      expect(round?.payload.content).toContain('t1');
      expect(round?.payload.content).not.toContain('思考第');
    });
  });

  describe('UpstreamRetrySignal', () => {
    it('传输层的重试信号直发 upstream_retry 事件，不混入 content/信封，也不打断本轮', async () => {
      const { ctx, runTool } = buildCtx({
        responses: [
          [
            {
              upstreamRetry: {
                attempt: 1,
                max: 3,
                code: 'server',
                delayMs: 1000,
              },
            },
            call('t1'),
          ] as LlmStreamChunk[],
          responseUser('done'),
        ],
        handler: okHandler,
      });

      const events = await collect(runReactLoop(ctx, runTool));
      const retries = events.filter(e => e.type === 'upstream_retry');
      expect(retries).toEqual([
        {
          type: 'upstream_retry',
          attempt: 1,
          max: 3,
          code: 'server',
          delayMs: 1000,
        },
      ]);
      // 只是信号:本轮正文照常解析执行
      expect(events.some(e => e.type === 'tool_call')).toBe(true);
      const round = ctx.log.find(e => e.type === 'assistant_output') as
        | { payload: { content: string } }
        | undefined;
      expect(round?.payload.content).toContain('t1');
    });
  });

  describe('ToolErrorFeedback', () => {
    it('yields tool_error and feeds the error back so the model can recover', async () => {
      const { ctx, calls, runTool } = buildCtx({
        responses: [call('t1'), responseUser('recovered')],
        handler: name =>
          name === 't1' ? { error: 'crashed' } : { output: 'ok' },
      });

      const events = await collect(runReactLoop(ctx, runTool));
      const errEvent = events.find(e => e.type === 'tool_error') as {
        toolName: string;
        error: string;
      };

      expect(errEvent).toBeDefined();
      expect(errEvent.toolName).toBe('t1');
      expect(errEvent.error).toBe('crashed');

      const secondMessages = calls[1].messages;
      expect(
        secondMessages.some(m => m.content.includes('Error executing tool')),
      ).toBe(true);
    });
  });

  describe('ParseErrorRecovery', () => {
    it('appends a parse-error observation and continues instead of throwing', async () => {
      const { ctx, calls, runTool } = buildCtx({
        responses: ['this is not json at all', responseUser('ok')],
        handler: okHandler,
      });

      const events = await collect(runReactLoop(ctx, runTool));
      const types = events.map(e => e.type);

      expect(types).toContain('loop_usage');
      expect(types).toContain('tool_call');
      expect(calls).toHaveLength(2);
      expect(
        calls[1].messages.some(m =>
          m.content.includes('Error parsing response'),
        ),
      ).toBe(true);
    });
  });

  describe('UnknownTool', () => {
    it('propagates a resolution failure (current behavior: fail, do not nudge)', async () => {
      const { ctx, runTool } = buildCtx({
        responses: [call('ghost')],
        handler: name => {
          if (name === 'ghost') throw new ToolNotFoundError('ghost');
          return { output: 'ok' };
        },
      });

      await expect(collect(runReactLoop(ctx, runTool))).rejects.toThrow(
        ToolNotFoundError,
      );
    });
  });

  describe('EmptyResponseNudge', () => {
    it('空响应追加 nudge observation 驱动重试，恢复后正常完成', async () => {
      const { ctx, calls, runTool } = buildCtx({
        responses: ['', responseUser('ok')],
        handler: okHandler,
      });

      const events = await collect(runReactLoop(ctx, runTool));

      expect(calls).toHaveLength(2);
      expect(calls[1].messages.some(m => m.content.includes('[System]'))).toBe(
        true,
      );
      expect(events.some(e => e.type === 'tool_call')).toBe(true);
    });

    it('连续 2 次空响应仍可救回；第 3 次空才判定模型故障 throw', async () => {
      const { ctx, runTool } = buildCtx({
        responses: ['', '', responseUser('ok')],
        handler: okHandler,
      });

      const events = await collect(runReactLoop(ctx, runTool));
      expect(events.some(e => e.type === 'tool_result')).toBe(true);
    });

    it('连续 3 次空响应 throw No response from model', async () => {
      const { ctx, calls, runTool } = buildCtx({
        responses: ['', '', ''],
        handler: okHandler,
      });

      await expect(collect(runReactLoop(ctx, runTool))).rejects.toThrow(
        'No response from model',
      );
      expect(calls).toHaveLength(3);
    });
  });

  describe('Cancellation', () => {
    it('rejects on the first iteration when the signal is pre-aborted', async () => {
      const controller = new AbortController();
      controller.abort();
      const { ctx, calls, runTool } = buildCtx({
        responses: [call('t1')],
        handler: okHandler,
        controller,
      });

      await expect(collect(runReactLoop(ctx, runTool))).rejects.toThrow();
      expect(calls).toHaveLength(0);
    });

    it('rejects on the next iteration after a mid-loop abort', async () => {
      const controller = new AbortController();
      const { ctx, calls, runTool } = buildCtx({
        responses: [call('t1'), call('t2'), responseUser('done')],
        handler: name => {
          if (name === 't2') controller.abort('mid');
          return { output: 'ok' };
        },
        controller,
      });

      await expect(collect(runReactLoop(ctx, runTool))).rejects.toThrow();
      expect(calls).toHaveLength(2);
    });
  });

  describe('LoopUsage', () => {
    it('emits a loop_usage event after each non-terminal tool iteration', async () => {
      const { ctx, runTool } = buildCtx({
        responses: [call('t1'), responseUser('done')],
        handler: okHandler,
      });

      const events = await collect(runReactLoop(ctx, runTool));
      const loopUsages = events.filter(e => e.type === 'loop_usage') as Array<{
        used: number;
        total: number;
      }>;

      // Only the t1 iteration emits loop_usage; the terminal response_user iteration does not.
      expect(loopUsages).toHaveLength(1);
      expect(typeof loopUsages[0].used).toBe('number');
      expect(loopUsages[0].total).toBe(128_000);
    });
  });

  describe('MessageGrowth', () => {
    it('grows the context fed to the LLM by one action + observation per turn', async () => {
      const { ctx, calls, runTool } = buildCtx({
        responses: [call('t1'), responseUser('done')],
        handler: okHandler,
      });

      await collect(runReactLoop(ctx, runTool));

      expect(calls).toHaveLength(2);
      const msgs = calls[1].messages;
      expect(msgs[0].role).toBe('user'); // seed
      expect(msgs[1].role).toBe('assistant'); // t1 tool-call JSON
      expect(msgs[1].content).toContain('t1');
      expect(msgs[2].role).toBe('user'); // observation
      expect(msgs[2].content).toContain('Observation:');
    });
  });

  describe('RoundObservationEvents', () => {
    it('round 逐字=assistant 定稿全文，observation 逐字=工作集 USER push（持久化行 ≡ LLM 所见）', async () => {
      const t1 = call('t1');
      const final = responseUser('done');
      const { ctx, runTool } = buildCtx({
        responses: [t1, final],
        handler: okHandler,
      });

      const events = await collect(runReactLoop(ctx, runTool));

      const roundContents = events
        .filter(e => e.type === 'round')
        .map(e => (e as { content: string }).content);
      expect(roundContents).toEqual([t1, final]);
      // round 携带上游 responseId(attempt 至多派发一次的对账凭据)
      const rounds = events.filter(e => e.type === 'round') as Array<{
        responseId?: string;
      }>;
      expect(rounds.map(r => r.responseId)).toEqual([
        'chatcmpl_test',
        'chatcmpl_test',
      ]);

      const obsContents = events
        .filter(e => e.type === 'observation')
        .map(e => (e as { content: string }).content);
      // 镜像↔落库契约:日志镜像里的工具结果与落库工件逐字一致
      const mirrored = ctx.log
        .filter(e => e.type === 'tool_result')
        .map(e => (e.payload as { observation: string }).observation);
      expect(obsContents).toEqual(mirrored);
    });

    it('parse-error 轮也发 round，observation 带 Error parsing 前缀', async () => {
      const { ctx, runTool } = buildCtx({
        responses: ['this is not xml at all', responseUser('ok')],
        handler: okHandler,
      });

      const events = await collect(runReactLoop(ctx, runTool));

      expect(events.filter(e => e.type === 'round')).toHaveLength(2);
      const obs = events.find(e => e.type === 'observation') as {
        content: string;
      };
      expect(obs.content).toContain('Error parsing response');
    });

    it('空响应 nudge 不发 round;nudge 作为 observation 回灌(模型所见即日志所有)', async () => {
      const { ctx, runTool } = buildCtx({
        responses: ['', responseUser('ok')],
        handler: okHandler,
      });

      const events = await collect(runReactLoop(ctx, runTool));

      expect(events.filter(e => e.type === 'round')).toHaveLength(1);
      const nudge = events.filter(e => e.type === 'observation');
      expect(nudge).toHaveLength(1);
      expect((nudge[0] as { content: string }).content).toContain(
        'previous response was empty',
      );
    });
  });

  describe('WindowOverflow', () => {
    it('投影视图超窗：直发投影器遥测(text_chunk) + 日志落解释行 + StopLoop 收尾', async () => {
      const { ctx, runTool } = buildCtx({
        responses: [call('t1')],
        handler: okHandler,
        seed: [{ role: 'user', content: 'x'.repeat(10_000) }],
        projector: new RunContextProjector(
          { resolveContextSize: () => 100 } as never,
          summaryStubLlm(),
          makeMockCache(),
          resourceStubs.toolService as never,
          resourceStubs.skillService as never,
        ),
      });

      const events = await collect(runReactLoop(ctx, runTool));
      const types = events.map(e => e.type);

      // 投影器塑形的遥测直发；解释行作为轮次定稿落库(刷新后气泡能看到)；无 LLM 调用、无工具执行
      expect(types).toEqual(['text_chunk', 'round']);
      expect(types.some(t => t === 'tool_call')).toBe(false);
      // 解释行落进日志镜像(尚无在途产出 → 历史撑满分支)
      const explained = ctx.log.filter(
        e =>
          e.type === 'assistant_output' &&
          (e.payload as { content: string }).content.includes(
            "couldn't be produced",
          ),
      );
      expect(explained).toHaveLength(1);
      expect((explained[0]!.payload as { content: string }).content).toContain(
        'history already fills',
      );
    });
  });

  describe('TerminalResponseUser', () => {
    it('ends the loop on response_user with a single LLM call and no loop_usage', async () => {
      const { ctx, calls, runTool } = buildCtx({
        responses: [responseUser('final')],
        handler: okHandler,
      });

      const events = await collect(runReactLoop(ctx, runTool));
      const types = events.map(e => e.type);

      expect(calls).toHaveLength(1);
      expect(types.filter(t => t === 'tool_call')).toHaveLength(1);
      expect(types).not.toContain('loop_usage');
    });

    it('response_user 失败不结束 loop：回灌 error 供模型重试', async () => {
      let failCount = 0;
      const failing: ToolHandler = () => {
        if (failCount++ === 0) {
          return { error: 'data/tts must be object' };
        }
        return { output: 'ok' };
      };
      // 第一次 response_user 失败 → 重试同参数成功。
      const { ctx, runTool } = buildCtx({
        responses: [
          responseUser('final'), // 触发一次(失败)
          responseUser('final'), // 重试(成功)
        ],
        handler: failing,
      });

      const events = await collect(runReactLoop(ctx, runTool));
      const types = events.map(e => e.type);

      expect(types.filter(t => t === 'tool_call')).toHaveLength(2);
      expect(types.filter(t => t === 'tool_error')).toHaveLength(1);
      // 失败回灌成 Observation（未退出）；随后重试成功才退出
      const errorObs = ctx.log.filter(
        e =>
          e.type === 'tool_result' &&
          (e.payload as { observation: string }).observation.includes(
            'Error executing tool',
          ),
      );
      expect(errorObs).toHaveLength(1);
    });
  });

  describe('加载记录与摘要', () => {
    const loadHandler: ToolHandler = (name, args) =>
      name === 'load'
        ? {
            output: {
              handle: `skill:${(args as { skill: string }).skill}`,
              chars: 5,
            },
          }
        : { output: `${name}_result` };

    it('load 成功 → 落一条 resource 行(只记句柄),不落 Observation;随后模型照常收尾', async () => {
      const { ctx, calls, runTool } = buildCtx({
        responses: [call('load', { skill: 'pdf' }), responseUser('ok')],
        handler: loadHandler,
      });

      const events = await collect(runReactLoop(ctx, runTool));

      expect(events.filter(e => e.type === 'resource')).toEqual([
        { type: 'resource', handle: 'skill:pdf' },
      ]);
      expect(events.some(e => e.type === 'observation')).toBe(false);
      expect(ctx.log.map(e => e.type)).toEqual([
        'assistant_output',
        'resource',
        'assistant_output',
      ]);
      // 第二步模型看到的是加载记录本身(正文由视图按句柄现取)
      expect(calls[1]!.messages.map(m => m.content)).toEqual([
        'do the task',
        expect.stringContaining('<tool>load</tool>'),
        'Loaded skill:pdf\n\n[no longer available]', // 测试投影器的技能服务是空实现 → 占位
      ]);
    });

    it('重复加载同一句柄 → 不再落 resource 行,只回一句已加载', async () => {
      const { ctx, runTool } = buildCtx({
        responses: [
          call('load', { skill: 'pdf' }),
          call('load', { skill: 'pdf' }),
          responseUser('ok'),
        ],
        handler: loadHandler,
      });

      const events = await collect(runReactLoop(ctx, runTool));

      expect(events.filter(e => e.type === 'resource')).toHaveLength(1);
      const nudge = events.find(e => e.type === 'observation') as {
        content: string;
      };
      expect(nudge.content).toBe('Observation: skill:pdf is already loaded.\n');
    });

    it('load 失败(句柄不存在)→ tool_error 与失败 Observation,不落 resource 行', async () => {
      const { ctx, runTool } = buildCtx({
        responses: [call('load', { skill: 'nope' }), responseUser('ok')],
        handler: (name, _args) =>
          name === 'load'
            ? { error: "Skill 'nope' not found. Available: pdf" }
            : { output: 'x' },
      });

      const events = await collect(runReactLoop(ctx, runTool));

      expect(events.some(e => e.type === 'tool_error')).toBe(true);
      expect(events.some(e => e.type === 'resource')).toBe(false);
      expect(events.find(e => e.type === 'observation')).toMatchObject({
        tool: 'load',
        digest: { failed: true },
      });
    });

    it('工具摘要随 Observation 落库(执行账本的原料)', async () => {
      const { ctx, runTool } = buildCtx({
        responses: [call('bash', { command: 'ls' }), responseUser('ok')],
        handler: () => ({
          output: { exitCode: 0 },
          digest: { cmd: 'ls', exitCode: 0 },
        }),
      });

      const events = await collect(runReactLoop(ctx, runTool));
      expect(events.find(e => e.type === 'observation')).toMatchObject({
        tool: 'bash',
        digest: { cmd: 'ls', exitCode: 0 },
      });
    });
  });

  describe('ParallelBatch', () => {
    /** 批调度测试用工具集：web_fetch/document_search 是 read，bash 是 write（栅栏）。 */
    const batchToolSet = () =>
      ToolSet.of([
        { id: 'web_fetch', mode: 'listed', kind: 'read' },
        { id: 'document_search', mode: 'listed', kind: 'read' },
        { id: 'bash', mode: 'listed', kind: 'write' },
      ]);

    /** 受控 ToolExecutor：记录 start/end 日志；fetchTotal>1 时 web_fetch 等全部启动后才完成（制造重叠窗口）。 */
    const controlledExecutor = (
      log: string[],
      fetchTotal = 0,
    ): ToolExecutor => {
      let release: (() => void) | undefined;
      const allStarted = new Promise<void>(r => {
        release = r;
      });
      let fetchStarted = 0;
      return (name, args) =>
        (async function* () {
          const id = args.id ?? 'x';
          log.push(`start:${name}:${id}`);
          if (name === 'web_fetch' && fetchTotal > 1) {
            fetchStarted++;
            if (fetchStarted === fetchTotal) release?.();
            else await allStarted;
          }
          yield {
            type: 'tool_call',
            callId: `tc_${name}_${id}`,
            toolName: name,
            toolArgs: args,
          };
          log.push(`end:${name}:${id}`);
          return { status: 'completed', observation: `obs-${id}` };
        })();
    };

    const batch = (actions: Array<[string, Record<string, unknown>]>): string =>
      actions.map(([tool, input]) => call(tool, input)).join('\n');

    it('parallel 段内并发重叠执行；Observation 按发射序回灌', async () => {
      const log: string[] = [];
      const { ctx, calls } = buildCtx({
        toolSet: batchToolSet(),
        responses: [
          batch([
            ['web_fetch', { id: 'a' }],
            ['web_fetch', { id: 'b' }],
          ]),
          responseUser('done'),
        ],
        handler: okHandler,
      });
      const events = await collect(
        runReactLoop(ctx, controlledExecutor(log, 2)),
      );

      // 重叠证明：两个 start 都先于任一 end（排除终态 response_user 调用）
      const batchLog = log.filter(l => !l.includes('response_user'));
      const starts = batchLog.filter(l => l.startsWith('start:'));
      const firstEnd = batchLog.findIndex(l => l.startsWith('end:'));
      expect(starts).toHaveLength(2);
      expect(
        batchLog.slice(0, firstEnd).filter(l => l.startsWith('start:')),
      ).toHaveLength(2);

      // 事件流包含两个批内 tool_call（另加终态 response_user 一次）
      expect(events.filter(e => e.type === 'tool_call')).toHaveLength(3);

      // Observation 按发射序（a → b），且相邻于 assistant 报文
      const msgs = calls[1].messages;
      expect(msgs[1].role).toBe('assistant');
      expect(msgs[2].content).toBe('Observation: obs-a\n');
      expect(msgs[3].content).toBe('Observation: obs-b\n');
    });

    it('serial 工具是栅栏：排干在飞行批后独自执行，后续 parallel 再放行', async () => {
      const log: string[] = [];
      const { ctx } = buildCtx({
        toolSet: batchToolSet(),
        responses: [
          batch([
            ['web_fetch', { id: 'a' }],
            ['bash', { id: 'x' }],
            ['document_search', { id: 'b' }],
          ]),
          responseUser('done'),
        ],
        handler: okHandler,
      });
      await collect(runReactLoop(ctx, controlledExecutor(log)));

      // 发射序执行：fetch a 完成 → bash 独自跑 → search b（排除终态 response_user 调用）
      expect(log.filter(l => !l.includes('response_user'))).toEqual([
        'start:web_fetch:a',
        'end:web_fetch:a',
        'start:bash:x',
        'end:bash:x',
        'start:document_search:b',
        'end:document_search:b',
      ]);
      // Observation 仍按发射序回灌
      const observations = ctx.log.filter(e => e.type === 'tool_result');
      expect(
        observations.map(
          o => (o.payload as { observation: string }).observation,
        ),
      ).toEqual([
        'Observation: obs-a\n',
        'Observation: obs-x\n',
        'Observation: obs-b\n',
      ]);
    });

    it('批内含控制流工具在 parse 层被拒 → parse-error 路径回灌', async () => {
      const { ctx, calls, runTool } = buildCtx({
        responses: [
          batch([
            ['web_fetch', { id: 'a' }],
            [ToolIds.RESPONSE_USER, { message: 'hi' }],
          ]),
          responseUser('done'),
        ],
        handler: okHandler,
      });

      const events = await collect(runReactLoop(ctx, runTool));

      expect(
        calls[1].messages.some(m =>
          m.content.includes('Error parsing response'),
        ),
      ).toBe(true);
      expect(events.filter(e => e.type === 'tool_call')).toHaveLength(1); // 仅恢复后的 response_user
    });
  });

  describe('GuardSeam', () => {
    it('守卫接缝：每个解析出动作的 tick review 一次（含 response_user 那一 tick）；parse 失败不 review', async () => {
      const reviewed: Array<string[] | undefined> = [];
      const spyHook: Hook = {
        id: 'spy',
        review: async function* (ctx: HookContext) {
          reviewed.push(ctx.pendingActions?.map(a => a.tool));
        },
      };
      const { ctx, runTool } = buildCtx({
        responses: [call('t1'), 'not xml at all', responseUser('done')],
        handler: okHandler,
        hooks: new LoopGuards([spyHook]),
      });

      await collect(runReactLoop(ctx, runTool));

      // t1 tick → review；parse 失败 tick → 不 review；response_user tick → review（守卫自行放行）
      expect(reviewed).toEqual([['t1'], ['response_user']]);
    });

    it('守卫产出的事件随流直发；StopLoop 结束循环', async () => {
      const { ctx, calls, runTool } = buildCtx({
        responses: [call('t1'), call('t2'), responseUser('never')],
        handler: okHandler,
        hooks: new LoopGuards([
          {
            id: 'effect-hook',
            review: async function* () {
              yield { type: 'text_chunk', content: 'guard says stop' };
              throw new StopLoop();
            },
          },
        ]),
      });

      const events = await collect(runReactLoop(ctx, runTool));
      expect(
        events.some(
          e => e.type === 'text_chunk' && e.content === 'guard says stop',
        ),
      ).toBe(true);
      expect(events.some(e => e.type === 'tool_call')).toBe(false);
      expect(calls).toHaveLength(1);
    });
  });
});
