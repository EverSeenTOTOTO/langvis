import { describe, it, expect, vi } from 'vitest';
import type { LlmMessage } from '@/shared/types/entities';
import type { AgentRunContext } from '@/server/modules/agent/domain/port/agent-run-context.port';
import type { CachePort } from '@/server/modules/agent/domain/port/cache.port';
import type { RunEvent } from '@/shared/types/events';
import { RunConfigVO } from '@/server/modules/agent/domain/model/run-config.vo';
import { AgentRun } from '@/server/modules/agent/domain/model/agent-run.entity';
import { RunContextProjector } from '@/server/modules/agent/application/service/run-context-projector';
import { serializeAction } from '@/server/modules/agent/domain/model/react-message';
import type { ContextConfig } from '@/server/shared/context';

// estimateTokens 用内容字符数代理（确定性、可控）。
vi.mock('@/server/utils/estimateTokens', () => ({
  estimateTokens: (msgs: { content?: string }[] | undefined) =>
    (msgs ?? []).reduce((s, m) => s + (m?.content?.length ?? 0), 0),
}));

/** body — 长于 CHUNK_SIZE(2000) 才会被桩。 */
const body = (n: number) => 'x'.repeat(n);
const obs = (b: string): LlmMessage => ({
  role: 'user',
  content: `Observation: ${b}`,
});
const userMsg = (b: string): LlmMessage => ({ role: 'user', content: b });
const assistant = (
  tool: string,
  input: Record<string, unknown>,
): LlmMessage => ({
  role: 'assistant',
  content: serializeAction({ tool, input }),
});

function makeProjector(opts: { contextSize?: number; recap?: string } = {}) {
  const offload = vi.fn(async () => ({
    $cached: 'fc_8a4e9674',
    $size: 600,
    $preview: '',
  }));
  const p = new RunContextProjector(
    { resolveContextSize: () => opts.contextSize } as never,
    { chatContent: async () => opts.recap ?? 'RECAP' } as never,
    { offload } as unknown as CachePort,
  );
  return { p, offload };
}

function makeCtx(
  messages: LlmMessage[],
  opts: { context?: ContextConfig; base?: number } = {},
): AgentRunContext {
  const config = RunConfigVO.of({
    tools: [],
    runtimeConfig: { model: {}, context: opts.context },
  });
  return {
    run: new AgentRun('run_test', config),
    runId: 'run_test',
    workDir: '/tmp/workdir',
    conversationId: 'conv_test',
    signal: new AbortController().signal,
    llm: {} as never,
    cache: {} as never,
    auth: {} as never,
    messages,
    base: opts.base ?? 0,
    config,
  } as unknown as AgentRunContext;
}

async function collect(
  gen: AsyncGenerator<RunEvent, void>,
): Promise<RunEvent[]> {
  const events: RunEvent[] = [];
  for await (const e of gen) events.push(e);
  return events;
}

// trimAge=2、keepRecent=4：目标须其后 ≥2 assistant 且出末 4 窗口。
const TRIM_CFG = (): ContextConfig => ({ trim: { age: 2, keepRecent: 4 } });
const MICRO_CFG = (): ContextConfig => ({
  trim: { age: 2, keepRecent: 4 },
  microCompact: { stepThreshold: 3, age: 2 },
});

describe('RunContextProjector — project（trim/micro-compact 读时视图）', () => {
  it('context 配置缺失 → 恒等视图，日志不动，无遥测', async () => {
    const { p, offload } = makeProjector();
    const log = [obs(body(8000)), userMsg('q')];
    const ctx = makeCtx(log, { context: undefined });

    const view = await p.project(ctx);

    expect(view.messages).toEqual(log);
    expect(view.events).toEqual([]);
    expect(offload).not.toHaveBeenCalled();
    expect(ctx.messages).toEqual(log); // append-only：日志永不改写
  });

  it('aged + 窗外 → 视图换桩（日志保持原文），offload 一次 memo 跨 tick', async () => {
    const { p, offload } = makeProjector();
    const log = [
      assistant('bash', { command: 'ls' }),
      obs(body(8000)),
      assistant('bash', { command: 'pwd' }),
      obs(body(9000)),
      assistant('bash', { command: 'id' }),
      obs(body(7000)),
      assistant('bash', { command: 'whoami' }),
      obs(body(100)),
      userMsg('tail'),
    ];
    const ctx = makeCtx(log, { context: TRIM_CFG() });

    const v1 = await p.project(ctx);
    const stubbed = v1.messages.filter(m =>
      m.content.includes('[offloaded to file'),
    );
    expect(stubbed).toHaveLength(2);
    expect(
      v1.events.filter(e => e.type === 'hook' && e.hookId === 'trim'),
    ).toHaveLength(1);
    // 日志不动：桩只存在于视图
    expect(ctx.messages[1]!.content).toBe(`Observation: ${body(8000)}`);
    // 桩含回取指引与配对动作 hint
    expect(stubbed[0]!.content).toContain('rg -n');
    expect(stubbed[0]!.content).toContain('bash-ls');

    const v2 = await p.project(ctx);
    expect(v2.events).toEqual([]); // 遥测只在增量时发
    expect(offload).toHaveBeenCalledTimes(2);
  });

  it('短正文/近窗口/seed 不桩；pinned 对与 fc 回取对跳过', async () => {
    const { p } = makeProjector();
    const log = [
      obs(body(8000)), // seed 段（base=1）——不桩
      assistant('list_tools', { tool: 'bash' }), // pinned 动作
      obs(body(8000)), // pinned 观测——原样
      assistant('bash', { command: 'cat sem__fc_8a4e9674' }), // fc 回取
      obs(body(8000)), // 回取副本——跳过
      assistant('bash', { command: 'true' }),
      obs(body(100)), // 短正文——不桩（且在窗口内）
      userMsg('tail'),
    ];
    const ctx = makeCtx(log, { context: TRIM_CFG(), base: 1 });

    const view = await p.project(ctx);

    const stubs = view.messages.filter(m =>
      m.content.includes('[offloaded to file'),
    );
    expect(stubs).toHaveLength(0);
  });

  it('micro-compact：步数过门后满龄桩被丢（视图级），被回取的桩保留', async () => {
    const { p } = makeProjector();
    // seed(0) asst(1) obsA(2) 回取(3) asst(4) obsB(5) asst(6) obsC(7) asst(8) obsD(9) tail(10)
    const log: LlmMessage[] = [
      userMsg('seed'),
      assistant('bash', { command: 'cmd0' }),
      obs(body(3000)),
      assistant('bash', { command: 'cat fc_8a4e9674' }), // 回取 obsA 的桩句柄
      assistant('bash', { command: 'cmd1' }),
      obs(body(3000)),
      assistant('bash', { command: 'cmd2' }),
      obs(body(3000)),
      assistant('bash', { command: 'cmd3' }),
      obs(body(3000)),
      userMsg('tail'),
    ];
    const ctx = makeCtx(log, { context: MICRO_CFG(), base: 1 });

    const view = await p.project(ctx);

    // obsA(2)/obsB(5) 满龄桩化且窗外；obsA 被后续回取保护、obsB 未被回取 → 丢弃。
    expect(
      view.events.filter(
        e => e.type === 'hook' && e.hookId === 'micro-compact',
      ),
    ).toHaveLength(1);
    expect(
      view.messages.some(m => m.content.includes('cmd1')),
      'obsB 的配对动作仍在视图',
    ).toBe(true);
    const stubRows = view.messages.filter(m =>
      m.content.includes('[offloaded to file'),
    );
    expect(stubRows).toHaveLength(1); // 仅 obsA 桩
    expect(view.messages).toHaveLength(10); // 11 行日志 - 1 丢弃（桩替换行仍在）
  });

  it('溢出：整体超窗 → overflow 标记（seedFills 按 last<base 区分）', async () => {
    const { p } = makeProjector({ contextSize: 100 });
    // seed 1 行 500 字，loop 空 → last 落在 seed 内
    const seedOnly = makeCtx([userMsg(body(500))], { base: 1 });
    const v1 = await p.project(seedOnly);
    expect(v1.overflow?.seedFills).toBe(true);
    expect(v1.events.map(e => e.type)).toEqual(['hook', 'text_chunk']);
    expect(v1.overflow?.text).toContain("couldn't be produced");

    // loop 有行 → last 在 loop 段
    const withLoop = makeCtx([userMsg(body(500)), obs(body(500))], { base: 1 });
    const v2 = await p.project(withLoop);
    expect(v2.overflow?.seedFills).toBe(false);
  });
});

describe('RunContextProjector — afterObservation（fold v2 追加标记 + loop_usage）', () => {
  const FOLD_CFG = (): ContextConfig => ({
    runFold: { threshold: 0.5, windowSize: 10, keepRecent: 2 },
  });

  function longRunCtx(rounds = 6): AgentRunContext {
    const log: LlmMessage[] = [userMsg('q')];
    for (let i = 0; i < rounds; i++)
      log.push(assistant('bash', { command: `cmd${i}` }), obs(body(300)));
    return makeCtx(log, { context: FOLD_CFG(), base: 1 });
  }

  it('过阈折叠：标记追加进日志、视图=seed+标记+末轮次；事件序 fold-hook → snapshot → loop_usage', async () => {
    const { p } = makeProjector({ contextSize: 1000, recap: 'THE RECAP' });
    const ctx = longRunCtx();
    const before = ctx.messages.length;

    const events = await collect(p.afterObservation(ctx));

    // 日志追加一行标记（append-only，不 splice）
    expect(ctx.messages.length).toBe(before + 1);
    const marker = ctx.messages.at(-1)!;
    expect(marker.role).toBe('user');
    expect(marker.content).toContain('THE RECAP');
    expect(
      marker.content.startsWith(
        'Observation: [earlier steps in this turn — summarized]',
      ),
    ).toBe(true);

    // 事件序：fold hook → snapshot(持久化工件) → loop_usage
    expect(events.map(e => e.type)).toEqual(['hook', 'snapshot', 'loop_usage']);
    expect((events[0] as { hookId: string }).hookId).toBe('run-fold');
    expect((events[1] as { content: string }).content).toBe('THE RECAP');

    // 视图：seed + 标记 + 末 keepRecent(2) 行；被折叠轮次不可见
    const view = await p.project(ctx);
    expect(view.messages).toHaveLength(1 + 1 + 2);
    expect(view.messages[1]!.content).toBe(marker.content);
    expect(view.messages[2]!.content).toBe(ctx.messages[before - 2]!.content);
    expect(view.messages[3]!.content).toBe(ctx.messages[before - 1]!.content);
  });

  it('pinned 对豁免折叠并重排到标记之后（视图可见、原序成对）', async () => {
    const { p } = makeProjector({ contextSize: 1000, recap: 'THE RECAP' });
    const log: LlmMessage[] = [userMsg('q')];
    log.push(assistant('bash', { command: 'a' }), obs(body(300)));
    log.push(assistant('list_tools', { tool: 'bash' }), obs(body(300))); // pinned 对
    log.push(assistant('bash', { command: 'b' }), obs(body(300)));
    log.push(assistant('bash', { command: 'c' }), obs(body(300)));
    const ctx = makeCtx(log, { context: FOLD_CFG(), base: 1 });

    await collect(p.afterObservation(ctx));

    const view = await p.project(ctx);
    // seed(1) + marker(1) + pinned 对(2) + 末 keepRecent(2)
    expect(view.messages).toHaveLength(6);
    const pinnedAction = view.messages[2]!;
    const pinnedObs = view.messages[3]!;
    expect(pinnedAction.content).toContain('list_tools');
    expect(pinnedObs.content).toContain('Observation:');
  });

  it('阈下 / 步数不足 / 空 recap → 无折叠，仅 loop_usage', async () => {
    const { p: pSmall } = makeProjector({ contextSize: 1_000_000, recap: 'R' });
    const under = await collect(pSmall.afterObservation(longRunCtx()));
    expect(under.map(e => e.type)).toEqual(['loop_usage']);

    const { p: pEmpty } = makeProjector({ contextSize: 1000, recap: '' });
    const empty = await collect(pEmpty.afterObservation(longRunCtx()));
    expect(empty.map(e => e.type)).toEqual(['loop_usage']);
    expect(empty[0]!.type).toBe('loop_usage');

    // 步数 ≤ keepRecent：单对轮次不折
    const { p: pTiny } = makeProjector({ contextSize: 10, recap: 'R' });
    const tinyLog: LlmMessage[] = [
      userMsg('q'),
      assistant('bash', { command: 'a' }),
      obs(body(300)),
    ];
    const tiny = await collect(
      pTiny.afterObservation(
        makeCtx(tinyLog, { context: FOLD_CFG(), base: 1 }),
      ),
    );
    expect(tiny.map(e => e.type)).toEqual(['loop_usage']);
  });

  it('连折滚动：第二折输入含旧标记（prior 线程化），旧标记让位新标记', async () => {
    const { p } = makeProjector({ contextSize: 1000, recap: 'RECAP-2' });
    const ctx = longRunCtx();
    await collect(p.afterObservation(ctx)); // 第一折
    const firstMarker = ctx.messages.at(-1)!;

    // 追加更多轮次再折
    for (let i = 0; i < 4; i++)
      ctx.messages.push(
        assistant('bash', { command: `more${i}` }),
        obs(body(300)),
      );
    const events = await collect(p.afterObservation(ctx));

    expect(events.map(e => e.type)).toEqual(['hook', 'snapshot', 'loop_usage']);
    const view = await p.project(ctx);
    // 视图只含最新标记；旧标记与被折轮次均不可见
    expect(view.messages.some(m => m === firstMarker)).toBe(false);
    expect(
      view.messages.filter(m => m.content.includes('RECAP-2')),
    ).toHaveLength(1);
  });
});
