import { describe, it, expect, vi } from 'vitest';
import type { LlmMessage } from '@/shared/types/entities';
import { AgentRunExecutor } from '@/server/modules/agent/application/service/agent-run-executor';
import { RunConfigVO } from '@/server/modules/agent/domain/model/run-config.vo';

function makeExecutor(feed: string | null = null): AgentRunExecutor {
  return new AgentRunExecutor(
    { publish: vi.fn() } as never,
    {} as never,
    {} as never,
    {} as never,
    {
      buildResolvedRunConfig: () =>
        RunConfigVO.of({ tools: [], runtimeConfig: { model: {} } }),
    } as never,
    { resolve: async () => ({ apply: async function* () {} }) } as never,
    { collectConversationFeed: () => feed } as never,
  );
}

describe('createRun（种子直通 + bg feed 注入）', () => {
  it('seed 原样入 working set（today/context 已由 assembleSeed 产出），base=seedBase', async () => {
    const seed: LlmMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '<today>d</today>' },
      { role: 'user', content: 'q' },
    ];
    const { ctx } = await makeExecutor().createRun({
      runId: 'run_x',
      workDir: '/tmp/w',
      conversationId: 'conv_x',
      runtimeConfig: { model: {} } as never,
      seed,
      seedBase: 2,
      toolSet: {} as never,
      interactive: true,
    });

    expect(ctx.messages).toEqual(seed);
    expect(ctx.base).toBe(2);
  });

  it('主 run 注入后台任务未读输出（base 外追加）；子 run（parentSignal）不感知', async () => {
    const base = {
      runId: 'run_x',
      workDir: '/tmp/w',
      conversationId: 'conv_x',
      runtimeConfig: { model: {} } as never,
      seed: [] as LlmMessage[],
      seedBase: 0,
      toolSet: {} as never,
      interactive: true,
    } as const;

    const main = await makeExecutor('[bash] job done').createRun(base);
    expect(main.ctx.messages.at(-1)!.content).toBe('[bash] job done');

    const child = await makeExecutor('[bash] job done').createRun({
      ...base,
      parentSignal: new AbortController().signal,
    });
    expect(child.ctx.messages).toHaveLength(0);
  });
});
