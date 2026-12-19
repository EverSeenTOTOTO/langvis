import { describe, it, expect } from 'vitest';
import type { LlmMessage } from '@/shared/types/entities';
import type { ConversationEvent } from '@/shared/types/conversation-event';
import { AgentRunExecutor } from '@/server/modules/agent/application/service/agent-run-executor';
import { RunConfigVO } from '@/server/modules/agent/domain/model/run-config.vo';

function makeExecutor(feed: string | null = null): AgentRunExecutor {
  return new AgentRunExecutor(
    {} as never,
    {} as never,
    {} as never,
    {
      buildResolvedRunConfig: () =>
        RunConfigVO.of({ tools: [], runtimeConfig: { model: {} } }),
    } as never,
    { resolve: async () => ({ review: async function* () {} }) } as never,
    { collectConversationFeed: () => feed } as never,
    { resolveContextSize: () => undefined } as never,
  );
}

describe('createRun（前缀直通 + 日志镜像 + bg feed 垫尾）', () => {
  const row: ConversationEvent = {
    id: 'evt_1',
    conversationId: 'conv_x',
    seq: 1,
    type: 'user_input',
    runId: null,
    payload: { content: 'q', files: null },
    at: new Date(0),
  };

  it('prefix 原样持有;events 拷贝成日志镜像的起点(不是同一数组)', async () => {
    const prefix: LlmMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: '<today>d</today>' },
    ];
    const events: ConversationEvent[] = [row];
    const { ctx } = await makeExecutor().createRun({
      runId: 'run_x',
      workDir: '/tmp/w',
      conversationId: 'conv_x',
      runtimeConfig: { model: {} } as never,
      prefix,
      events,
      toolSet: {} as never,
    });

    expect(ctx.prefix).toEqual(prefix);
    expect(ctx.log).toEqual(events);
    expect(ctx.log).not.toBe(events);
    expect(ctx.trailer).toBeUndefined();
    expect(ctx.projected).toEqual([]);
  });

  it('视图末尾(trailer,不落库):会话环境在前、后台任务未读输出在后;子 run(parentSignal)不感知后台任务输出', async () => {
    const base = {
      runId: 'run_x',
      workDir: '/tmp/w',
      conversationId: 'conv_x',
      runtimeConfig: { model: {} } as never,
      prefix: [] as LlmMessage[],
      environment: '<session-context>env</session-context>',
      events: [] as ConversationEvent[],
      toolSet: {} as never,
    } as const;

    const main = await makeExecutor('[bash] job done').createRun(base);
    expect(main.ctx.trailer).toEqual([
      { role: 'user', content: '<session-context>env</session-context>' },
      { role: 'user', content: '[bash] job done' },
    ]);
    expect(main.ctx.log).toHaveLength(0);

    // 子 run 默认不带会话环境(由启动方决定),也不感知会话后台任务
    const child = await makeExecutor('[bash] job done').createRun({
      ...base,
      environment: undefined,
      parentSignal: new AbortController().signal,
    });
    expect(child.ctx.trailer).toBeUndefined();

    // 启动方给了环境就照带——只属于主 run 的是后台任务输出
    const childWithEnv = await makeExecutor('[bash] job done').createRun({
      ...base,
      parentSignal: new AbortController().signal,
    });
    expect(childWithEnv.ctx.trailer).toEqual([
      { role: 'user', content: '<session-context>env</session-context>' },
    ]);
  });
});
