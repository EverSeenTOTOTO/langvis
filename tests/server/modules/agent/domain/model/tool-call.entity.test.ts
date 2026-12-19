import { describe, it, expect, vi } from 'vitest';
import { ToolCall } from '@/server/modules/agent/domain/model/tool-call.entity';
import { ToolOutputPipeline } from '@/server/modules/agent/domain/model/tool-output-pipeline';
import { contextBudget } from '@/server/shared/context/budget';
import type { Tool } from '@/server/modules/agent/domain/model/tool.base';
import { AgentRun } from '@/server/modules/agent/domain/model/agent-run.entity';
import { RunConfigVO } from '@/server/modules/agent/domain/model/run-config.vo';
import type {
  AgentRunContext,
  ToolRunResult,
} from '@/server/modules/agent/domain/port/agent-run-context.port';
import { noopTelemetry } from '@/server/shared/run-telemetry';
import type { CachePort } from '@/server/modules/agent/domain/port/cache.port';
import type { LlmMessage } from '@/shared/types/entities';
import type { AuthorizationPort } from '@/server/modules/agent/domain/port/authorization.port';
import type { LlmPort } from '@/server/shared/llm.port';
import type { RunEvent } from '@/shared/types/events';

function makeMockTool(
  config: { untrustedOutput?: boolean; output?: unknown; id?: string } = {},
): Tool {
  return {
    id: config.id ?? 'mock-tool',
    config: config.untrustedOutput ? { untrustedOutput: true } : {},
    call: vi.fn().mockImplementation(function* () {
      return config.output ?? 'tool output';
    }),
  } as unknown as Tool;
}

function makeMockCache(): CachePort {
  return {
    offload: vi.fn(async () => ({
      $cached: '.langvis/offload/fc_abc12345',
      $size: 4096,
      $preview: '',
    })),
  } as unknown as CachePort;
}

function noopAuth(): AuthorizationPort {
  return {
    ensureApproved: async function* () {
      /* test 不验证授权 */
    },
  };
}

function makeMockLlm(): LlmPort {
  return {
    chat: vi.fn(),
    chatContent: vi.fn(),
    embed: vi.fn(),
    tts: vi.fn(),
    stt: vi.fn(),
  } as unknown as LlmPort;
}

function makeCtx(runtimeConfig: Record<string, unknown> = {}): AgentRunContext {
  const config = RunConfigVO.of({ tools: [], runtimeConfig });
  const cache = makeMockCache();
  return {
    run: new AgentRun('run_1', config),
    config,
    runId: 'run_1',
    workDir: '/tmp/workdir',
    conversationId: 'conv_1',
    usagePool: { consumed: 0 },
    signal: new AbortController().signal,
    llm: makeMockLlm(),
    cache,
    auth: noopAuth(),
    prefix: [],
    log: [],
    projected: [],
    telemetry: noopTelemetry,
    projector: {
      project: async () => ({
        messages: [] as LlmMessage[],
        tokens: 0,
        total: undefined,
        events: [],
      }),
    },
    pipeline: new ToolOutputPipeline(
      cache,
      contextBudget(32_000, runtimeConfig.context as never),
    ),
  };
}

function createToolCall(tool?: Tool, ctx?: AgentRunContext): ToolCall {
  return new ToolCall(
    'tc_1',
    tool ?? makeMockTool(),
    { input: 'test' },
    ctx ?? makeCtx(),
  );
}

async function collect(
  gen: AsyncGenerator<RunEvent, ToolRunResult>,
): Promise<RunEvent[]> {
  const events: RunEvent[] = [];
  for await (const e of gen) events.push(e);
  return events;
}

/** 跑完整个 execute,取它的完成值。 */
async function resultOf(
  gen: AsyncGenerator<RunEvent, ToolRunResult>,
): Promise<ToolRunResult> {
  for (;;) {
    const r = await gen.next();
    if (r.done) return r.value;
  }
}

describe('ToolCall', () => {
  describe('execute', () => {
    it('未配置上限：不落盘，observation 即原文', async () => {
      const ctx = makeCtx();
      const toolCall = createToolCall(makeMockTool(), ctx);
      await collect(toolCall.execute());
      expect(ctx.cache.offload).not.toHaveBeenCalled();
      expect(toolCall.observation).toBe('tool output');
    });

    it('写入时限流：超限 → 全文落盘一次，observation 只剩桩，tool_result 仍带全文', async () => {
      const output = `HEAD-LINE\n${'x'.repeat(2000)}\nTAIL-MARKER`;
      const ctx = makeCtx({ context: { toolOutputCap: 200 } });
      const toolCall = createToolCall(makeMockTool({ output }), ctx);
      const events = await collect(toolCall.execute());

      expect(ctx.cache.offload).toHaveBeenCalledTimes(1);
      expect(ctx.cache.offload).toHaveBeenCalledWith(
        '/tmp/workdir',
        output,
        'mock-tool-test',
      );
      const stub = toolCall.observation;
      expect(stub).toContain('HEAD-LINE');
      expect(stub).toContain(
        '[offloaded to file .langvis/offload/fc_abc12345]',
      );
      expect(stub).toContain(
        'rg -n "<keyword>" -C3 .langvis/offload/fc_abc12345',
      );
      expect(stub).not.toContain('TAIL-MARKER');
      expect(events.at(-1)).toMatchObject({ type: 'tool_result', output });
    });

    it('等于上限不桩；非字符串输出以 JSON 文本落盘', async () => {
      const ctx = makeCtx({ context: { toolOutputCap: 10 } });
      await collect(
        createToolCall(makeMockTool({ output: 'x'.repeat(10) }), ctx).execute(),
      );
      expect(ctx.cache.offload).not.toHaveBeenCalled();

      const structured = { key: 'value', pad: 'z'.repeat(50) };
      const toolCall = createToolCall(
        makeMockTool({ output: structured }),
        ctx,
      );
      await collect(toolCall.execute());
      expect(ctx.cache.offload).toHaveBeenCalledWith(
        '/tmp/workdir',
        JSON.stringify(structured),
        'mock-tool-test',
      );
      expect(toolCall.observation).toContain(
        '[offloaded to file .langvis/offload/fc_abc12345]',
      );
    });

    it('摘要:成功时由工具自述,随结果返回(执行账本的原料;不进 observation)', async () => {
      const digest = vi.fn(
        (_input: Record<string, unknown>, output?: unknown) => ({
          cmd: 'ls',
          exitCode: (output as { exitCode: number }).exitCode,
        }),
      );
      const output = { exitCode: 1, stdout: '' };
      const tool = {
        ...makeMockTool({ output }),
        digest,
      } as unknown as Tool;
      const toolCall = createToolCall(tool);
      const result = await resultOf(toolCall.execute());

      expect(digest).toHaveBeenCalledWith({ input: 'test' }, output);
      expect(result.digest).toEqual({ cmd: 'ls', exitCode: 1 });
      expect(result.output).toBe(output);
      expect(result.observation).toBe(JSON.stringify(output));
    });

    it('摘要:工具失败时统一带 failed: true;工具没实现 digest 则没有摘要', async () => {
      const digest = vi.fn((input: Record<string, unknown>) => ({
        cmd: input.command,
      }));
      const failing = {
        ...makeMockTool(),
        call: vi.fn().mockImplementation(function* () {
          throw new Error('boom');
        }),
        digest,
      } as unknown as Tool;
      const failed = await resultOf(createToolCall(failing).execute());
      expect(failed.status).toBe('failed');
      expect(digest).toHaveBeenCalledWith({ input: 'test' }, undefined, 'boom');
      expect(failed.digest).toEqual({ failed: true, cmd: undefined });

      const plain = await resultOf(createToolCall(makeMockTool()).execute());
      expect(plain.digest).toBeUndefined();
    });

    it('untrusted 工具超限：预览留在标签内、落盘指引在标签外，标签保持平衡', async () => {
      const ctx = makeCtx({ context: { toolOutputCap: 100 } });
      const toolCall = createToolCall(
        makeMockTool({
          untrustedOutput: true,
          output: `<script>alert(1)</script>${'y'.repeat(300)}`,
        }),
        ctx,
      );
      await collect(toolCall.execute());
      const stub = toolCall.observation;
      expect(stub.startsWith('<untrusted_content>\n')).toBe(true);
      expect(stub).toContain('\n</untrusted_content>\n[offloaded to file');
      expect(stub.match(/<\/?untrusted_content>/g)).toEqual([
        '<untrusted_content>',
        '</untrusted_content>',
      ]);
    });

    it('yields tool_call then tool_result on success', async () => {
      const toolCall = createToolCall();
      const events = await collect(toolCall.execute());
      expect(events[0].type).toBe('tool_call');
      expect((events[0] as any).callId).toBe('tc_1');
      expect((events[0] as any).toolName).toBe('mock-tool');
      expect(events[events.length - 1].type).toBe('tool_result');
      expect(toolCall.status).toBe('completed');
    });

    it('yields tool_error on tool exception', async () => {
      const failingTool: Tool = {
        id: 'fail-tool',
        config: {},
        call: vi.fn().mockImplementation(function* () {
          throw new Error('Tool crashed');
        }),
      } as unknown as Tool;

      const toolCall = createToolCall(failingTool);
      const events = await collect(toolCall.execute());
      const errorEvent = events.find(e => e.type === 'tool_error') as any;
      expect(errorEvent).toBeDefined();
      expect(errorEvent.error).toBe('Tool crashed');
      expect(toolCall.status).toBe('failed');
    });

    it('returns { observation, status } with raw output untouched', async () => {
      const toolCall = createToolCall();
      const gen = toolCall.execute();
      let result: ToolRunResult | undefined;
      // drive to completion and read return value
      while (true) {
        const r = await gen.next();
        if (r.done) {
          result = r.value;
          break;
        }
      }
      expect(result?.status).toBe('completed');
      expect(result?.observation).toBe('tool output');
    });
  });

  describe('ctx getters', () => {
    it('exposes signal/workDir/runId/llm from ctx', () => {
      const ctx = makeCtx();
      const toolCall = createToolCall(makeMockTool(), ctx);
      expect(toolCall.signal).toBe(ctx.signal);
      expect(toolCall.workDir).toBe('/tmp/workdir');
      expect(toolCall.runId).toBe('run_1');
      expect(toolCall.llm).toBe(ctx.llm);
    });
  });

  describe('observation', () => {
    it('returns raw output for trusted tools', () => {
      const toolCall = createToolCall(makeMockTool({ untrustedOutput: false }));
      (toolCall as any).complete('raw output');
      expect(toolCall.observation).toBe('raw output');
    });

    it('returns error message for failed status', () => {
      const toolCall = createToolCall();
      (toolCall as any).fail('something went wrong');
      expect(toolCall.observation).toContain('Error executing tool');
      expect(toolCall.observation).toContain('something went wrong');
    });
  });

  describe('status transitions', () => {
    it('starts pending', () => {
      expect(createToolCall().status).toBe('pending');
    });
    it('transitions to completed', () => {
      const tc = createToolCall();
      (tc as any).complete('output');
      expect(tc.status).toBe('completed');
    });
    it('transitions to failed', () => {
      const tc = createToolCall();
      (tc as any).fail('error');
      expect(tc.status).toBe('failed');
    });
  });
});
