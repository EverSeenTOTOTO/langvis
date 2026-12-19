import { describe, it, expect, vi } from 'vitest';
import { LoopSignal, StopLoop } from '@/server/modules/agent/domain/model/hook';
import { ToolIds } from '@/shared/constants';
import type { LlmMessage } from '@/shared/types/entities';
import type {
  AgentRunContext,
  ParsedAction,
} from '@/server/modules/agent/domain/port/agent-run-context.port';
import type { RunEvent } from '@/shared/types/events';
import { RunConfigVO } from '@/server/modules/agent/domain/model/run-config.vo';
import { CumulativeBudgetHook } from '@/server/modules/agent/application/hooks/cumulative-budget-hook';

// 控制 estimateTokens 返回值——CumulativeBudgetHook 用它累加 consumed。per-test 设值。
const mockTokens = vi.hoisted(() => ({ value: 0 }));
vi.mock('@/server/utils/estimateTokens', () => ({
  estimateTokens: () => mockTokens.value,
}));

async function collect(
  gen: AsyncGenerator<RunEvent, void>,
): Promise<{ events: RunEvent[]; ret: LoopSignal | undefined }> {
  const events: RunEvent[] = [];
  let ret: LoopSignal | undefined;
  try {
    for (;;) {
      const r = await gen.next();
      if (r.done) break;
      events.push(r.value);
    }
  } catch (e) {
    if (!(e instanceof LoopSignal)) throw e;
    ret = e;
  }
  return { events, ret };
}

function ctxWith(
  projected: LlmMessage[],
  guard: { maxTokenUsage: number },
  pendingAction?: ParsedAction,
  usagePool = { consumed: 0 },
): AgentRunContext {
  const config = RunConfigVO.of({
    tools: [],
    runtimeConfig: {
      model: {},
      guard: {
        maxIterations: 1000,
        maxTokenUsage: guard.maxTokenUsage,
        stuckThreshold: 5,
      },
    },
  });
  return {
    runId: 'run_test',
    // 成本口径 = 本 tick 实际发送的视图
    projected,
    log: [],
    config,
    usagePool,
    pendingActions: pendingAction ? [pendingAction] : undefined,
  } as unknown as AgentRunContext;
}

describe('CumulativeBudgetHook（累计 token 用量兜底，阈值取自 guard.maxTokenUsage）', () => {
  it('未超额 → next，无事件、不 append', async () => {
    mockTokens.value = 100;
    const ctx = ctxWith(
      [{ role: 'assistant', content: '{"tool":"search","input":{"q":"x"}}' }],
      { maxTokenUsage: 1_000_000 },
    );
    const before = ctx.log.length;
    const { events, ret } = await collect(
      new CumulativeBudgetHook().review(ctx),
    );
    expect(ret).toBeUndefined();
    expect(events).toHaveLength(0);
    expect(ctx.log.length).toBe(before);
  });

  it('超额且模型未答复 → text_chunk + append 合成 response_user + break', async () => {
    mockTokens.value = 1_200_000;
    const ctx = ctxWith(
      [
        {
          role: 'assistant',
          content: JSON.stringify({ tool: 'search', input: { q: 'x' } }),
        },
      ],
      { maxTokenUsage: 1_000_000 },
      { tool: 'search', input: { q: 'x' } },
    );
    const before = ctx.log.length;
    const { events, ret } = await collect(
      new CumulativeBudgetHook().review(ctx),
    );
    expect(ret).toBeInstanceOf(StopLoop);
    // 给用户的说明 + 它的落库工件
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      type: 'text_chunk',
      content: expect.stringContaining('token budget'),
    });
    expect(events[1]).toMatchObject({ type: 'round' });
    expect(ctx.log.length).toBe(before + 1);
    // 说明性回答以 response_user 信封落进日志镜像(随工件持久化)
    const appended = ctx.log.at(-1)!;
    expect(appended.type).toBe('assistant_output');
    expect((appended.payload as { content: string }).content).toContain(
      ToolIds.RESPONSE_USER,
    );
  });

  it('超额但模型已正当 response_user → 放行 next，不覆盖', async () => {
    mockTokens.value = 1_200_000;
    const ctx = ctxWith(
      [
        {
          role: 'assistant',
          content: JSON.stringify({
            tool: ToolIds.RESPONSE_USER,
            input: { message: 'done' },
          }),
        },
      ],
      { maxTokenUsage: 1_000_000 },
      { tool: ToolIds.RESPONSE_USER, input: { message: 'done' } },
    );
    const before = ctx.log.length;
    const { events, ret } = await collect(
      new CumulativeBudgetHook().review(ctx),
    );
    expect(ret).toBeUndefined();
    expect(events).toHaveLength(0);
    expect(ctx.log.length).toBe(before);
  });

  it('用量记在作业级用量池上:子 agent(另一个 hook 实例)的消耗计入同一个池,池空即拦', async () => {
    mockTokens.value = 600;
    const pool = { consumed: 0 };
    const guard = { maxTokenUsage: 1500 };
    // 父 agent 一步、子 agent 一步,各自都看同一个池:1200 ≤ 1500 谁都不拦
    expect(
      (
        await collect(
          new CumulativeBudgetHook().review(
            ctxWith([], guard, undefined, pool),
          ),
        )
      ).ret,
    ).toBeUndefined();
    expect(
      (
        await collect(
          new CumulativeBudgetHook().review(
            ctxWith([], guard, undefined, pool),
          ),
        )
      ).ret,
    ).toBeUndefined();
    // 第三步(任意 agent)把池推过预算 → 拦下
    expect(
      (
        await collect(
          new CumulativeBudgetHook().review(
            ctxWith([], guard, undefined, pool),
          ),
        )
      ).ret,
    ).toBeInstanceOf(StopLoop);
    expect(pool.consumed).toBe(1800);
  });

  it('guard 缺失 → 不启用（next）', async () => {
    mockTokens.value = 1_200_000;
    const config = RunConfigVO.of({ tools: [], runtimeConfig: { model: {} } });
    const ctx = {
      runId: 'run_test',
      usagePool: { consumed: 0 },
      projected: [
        { role: 'assistant', content: '{"tool":"search","input":{}}' },
      ],
      log: [],
      config,
    } as unknown as AgentRunContext;
    const { events, ret } = await collect(
      new CumulativeBudgetHook().review(ctx),
    );
    expect(ret).toBeUndefined();
    expect(events).toHaveLength(0);
  });
});
