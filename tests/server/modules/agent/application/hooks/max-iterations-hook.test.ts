import { describe, it, expect } from 'vitest';
import { LoopSignal, StopLoop } from '@/server/modules/agent/domain/model/hook';
import { ToolIds } from '@/shared/constants';
import type { AgentRunContext } from '@/server/modules/agent/domain/port/agent-run-context.port';
import type { RunEvent } from '@/shared/types/events';
import { RunConfigVO } from '@/server/modules/agent/domain/model/run-config.vo';
import { MaxIterationsHook } from '@/server/modules/agent/application/hooks/max-iterations-hook';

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

/** 每次 review = 一个解析出动作的 tick；guard 仅 maxIterations 生效。 */
function ctxWith(maxIterations: number, action = 'search'): AgentRunContext {
  const config = RunConfigVO.of({
    tools: [],
    runtimeConfig: {
      model: {},
      guard: { maxIterations, maxTokenUsage: 1_000_000, stuckThreshold: 5 },
    },
  });
  return {
    runId: 'run_test',
    log: [],
    config,
    pendingActions: [{ tool: action, input: {} }],
  } as unknown as AgentRunContext;
}

describe('MaxIterationsHook（迭代上限兜底，阈值取自 guard.maxIterations）', () => {
  it('未到上限 → 累计 ticks、next、无事件', async () => {
    const hook = new MaxIterationsHook();
    for (let i = 0; i < 2; i++) {
      const { events, ret } = await collect(hook.review(ctxWith(3)));
      expect(ret).toBeUndefined();
      expect(events).toHaveLength(0);
    }
  });

  it('到上限 → text_chunk(说明到顶) + break', async () => {
    const hook = new MaxIterationsHook();
    const cap = 3;
    for (let i = 0; i < cap - 1; i++) await collect(hook.review(ctxWith(cap)));
    const { events, ret } = await collect(hook.review(ctxWith(cap)));
    expect(ret).toBeInstanceOf(StopLoop);
    expect(events).toHaveLength(2);
    expect(events[0]).toMatchObject({
      type: 'text_chunk',
      content: expect.stringContaining('iteration limit'),
    });
    expect(events[1]).toMatchObject({ type: 'round' });
  });

  it('模型已在回答（response_user）→ 放行且不计步：最终回答不会被上限拦在门外', async () => {
    const hook = new MaxIterationsHook();
    for (let i = 0; i < 5; i++) {
      const { events, ret } = await collect(
        hook.review(ctxWith(1, ToolIds.RESPONSE_USER)),
      );
      expect(ret).toBeUndefined();
      expect(events).toHaveLength(0);
    }
  });

  it('guard 缺失 → 不启用（next）', async () => {
    const config = RunConfigVO.of({ tools: [], runtimeConfig: { model: {} } });
    const ctx = {
      runId: 'run_test',
      messages: [{ role: 'user', content: 'obs' }],
      config,
    } as unknown as AgentRunContext;
    const { events, ret } = await collect(new MaxIterationsHook().review(ctx));
    expect(ret).toBeUndefined();
    expect(events).toHaveLength(0);
  });
});
