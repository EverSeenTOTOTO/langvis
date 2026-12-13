import { describe, it, expect, vi } from 'vitest';
import { ToolCall } from '@/server/modules/agent/domain/model/tool-call.entity';
import type { Tool } from '@/server/modules/agent/domain/model/tool.base';
import { AgentRun } from '@/server/modules/agent/domain/model/agent-run.entity';
import { RunConfigVO } from '@/server/modules/agent/domain/model/run-config.vo';
import type {
  AgentRunContext,
  ToolRunResult,
} from '@/server/modules/agent/domain/port/agent-run-context.port';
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
  return {
    run: new AgentRun('run_1', config),
    config,
    runId: 'run_1',
    workDir: '/tmp/workdir',
    conversationId: 'conv_1',
    signal: new AbortController().signal,
    llm: makeMockLlm(),
    cache: makeMockCache(),
    auth: noopAuth(),
    prefix: [],
    log: [],
    projected: [],
    projector: {
      project: async () => ({
        messages: [] as LlmMessage[],
        tokens: 0,
        total: undefined,
        events: [],
      }),
    },
    interactive: true,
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

    it('pinned 工具超限也不桩：schema / skill 正文必须原样留在上下文', async () => {
      const body = 'y'.repeat(500);
      const ctx = makeCtx({ context: { toolOutputCap: 200 } });
      const toolCall = createToolCall(
        makeMockTool({ output: body, id: 'skill_call' }),
        ctx,
      );
      await collect(toolCall.execute());
      expect(ctx.cache.offload).not.toHaveBeenCalled();
      expect(toolCall.observation).toBe(body);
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

    it('wraps output for untrusted tools', () => {
      const toolCall = createToolCall(makeMockTool({ untrustedOutput: true }));
      (toolCall as any).complete('external content');
      expect(toolCall.observation).toContain('<untrusted_content>');
      expect(toolCall.observation).toContain('external content');
    });

    it('returns error message for failed status', () => {
      const toolCall = createToolCall();
      (toolCall as any).fail('something went wrong');
      expect(toolCall.observation).toContain('Error executing tool');
      expect(toolCall.observation).toContain('something went wrong');
    });

    it('stringifies non-string output', () => {
      const toolCall = createToolCall();
      (toolCall as any).complete({ key: 'value' });
      expect(toolCall.observation).toBe(JSON.stringify({ key: 'value' }));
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
