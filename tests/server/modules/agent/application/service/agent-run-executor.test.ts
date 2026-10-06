import { describe, it, expect } from 'vitest';
import {
  parseResponse,
  restoreReactMessage,
} from '@/server/modules/agent/domain/model/react-message';
import type { LlmMessage } from '@/shared/types/entities';
import { AgentRunExecutor } from '@/server/modules/agent/application/service/agent-run-executor';
import { RunContextProjector } from '@/server/modules/agent/application/service/run-context-projector';
import { RunConfigVO } from '@/server/modules/agent/domain/model/run-config.vo';
import type {
  AgentRunContext,
  RunProjector,
} from '@/server/modules/agent/domain/port/agent-run-context.port';

function identityProjector(): RunProjector {
  return {
    project: async (ctx: AgentRunContext) => ({
      messages: ctx.messages,
      tokens: 0,
      total: undefined,
      stubbedDelta: 0,
      droppedDelta: 0,
    }),
    afterObservation: async function* () {},
  };
}

function makeExecutor(): AgentRunExecutor {
  const noopStageOrHook = { apply: async function* () {} };
  return new AgentRunExecutor(
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {
      buildResolvedRunConfig: () =>
        RunConfigVO.of({ tools: [], runtimeConfig: { model: {} } }),
    } as never,
    {
      resolve: async (token: unknown) =>
        token === RunContextProjector ? identityProjector() : noopStageOrHook,
    } as never,
    { collectConversationFeed: () => null } as never,
  );
}

describe('restoreReactMessage', () => {
  it('assistant 文本 → 纯 response_user XML（信封统一，无 thought）', () => {
    const m = restoreReactMessage({
      role: 'assistant',
      content: 'hello',
    });
    expect(m.role).toBe('assistant');
    expect(parseResponse(m.content)[0]).toEqual({
      tool: 'response_user',
      input: { message: 'hello' },
    });
  });

  it('裸 assistant 与 system 同形透传', () => {
    const m = restoreReactMessage({ role: 'assistant', content: 'hi' });
    expect(parseResponse(m.content)[0]).toEqual({
      tool: 'response_user',
      input: { message: 'hi' },
    });
  });

  it('非 assistant 原样透传（role+content）', () => {
    expect(restoreReactMessage({ role: 'system', content: 'sys' })).toEqual({
      role: 'system',
      content: 'sys',
    });
    expect(restoreReactMessage({ role: 'user', content: 'q' })).toEqual({
      role: 'user',
      content: 'q',
    });
  });

  it('raw assistant（轮次明细行）原样透传——已是工具调用信封，不再包 response_user', () => {
    const envelope =
      '<tool_call><tool>t1</tool><input><x>1</x></input></tool_call>';
    expect(
      restoreReactMessage({ role: 'assistant', content: envelope, raw: true }),
    ).toEqual({ role: 'assistant', content: envelope });
  });

  it('作为 Array.map 的逐项函数：整条种子链式还原', () => {
    // 镜像 createRun 的用法：params.seed.map(restoreReactMessage)
    const seed: LlmMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'q' },
      { role: 'assistant', content: 'a' },
    ];
    const out = seed.map(restoreReactMessage);
    expect(out[0]).toEqual({ role: 'system', content: 'sys' });
    expect(out[1]).toEqual({ role: 'user', content: 'q' });
    expect(parseResponse(out[2]!.content)[0]).toEqual({
      tool: 'response_user',
      input: { message: 'a' },
    });
  });
});

describe('createRun（ephemeral 日期行）', () => {
  it('working set 在 system 后插入 <today> 行，base 覆盖它；seed 原序不变', async () => {
    const { ctx } = await makeExecutor().createRun({
      runId: 'run_x',
      workDir: '/tmp/w',
      conversationId: 'conv_x',
      runtimeConfig: { model: {} } as never,
      seed: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'q' },
      ],
      toolSet: {} as never,
      interactive: true,
    });
    expect(ctx.messages).toHaveLength(3);
    expect(ctx.messages[1]!.role).toBe('user');
    expect(ctx.messages[1]!.content).toMatch(/^<today>.+<\/today>$/);
    expect(ctx.messages[2]!.content).toBe('q');
    expect(ctx.base).toBe(3); // seed 2 + today 1
  });
});
