import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { LlmMessage } from '@/shared/types/entities';
import type {
  CompactPayload,
  ConversationEvent,
  ConversationEventPayload,
} from '@/shared/types/conversation-event';
import type { AgentRunContext } from '@/server/modules/agent/domain/port/agent-run-context.port';
import type { CachePort } from '@/server/modules/agent/domain/port/cache.port';
import type { RunEvent } from '@/shared/types/events';
import { RunConfigVO } from '@/server/modules/agent/domain/model/run-config.vo';
import { AgentRun } from '@/server/modules/agent/domain/model/agent-run.entity';
import { RunContextProjector } from '@/server/modules/agent/application/service/run-context-projector';

// 视图接缝:每个 tick 调模型前投影日志镜像;超过 contextSize×threshold 先压缩(追加一条 summary 行)。
// estimateTokens 用内容字符数代理(确定性、可控)。
vi.mock('@/server/utils/estimateTokens', () => ({
  estimateTokens: (msgs: { content?: string }[] | undefined) =>
    (msgs ?? []).reduce((s, m) => s + (m?.content?.length ?? 0), 0),
}));

let seq = 0;
beforeEach(() => {
  seq = 0;
});

function row(
  type: ConversationEvent['type'],
  payload: ConversationEventPayload,
): ConversationEvent {
  return {
    id: `evt_${++seq}`,
    conversationId: 'conv_test',
    seq,
    type,
    runId: 'job_test',
    payload,
    at: new Date(0),
  };
}
const user = (content: string) => row('user_input', { content, files: null });
const out = (content: string) => row('assistant_output', { content });
const obs = (observation: string, tool = 'bash') =>
  row('tool_result', { observation, tool });
const loaded = (handle: string) => row('resource', { handle });
const skillServiceOf = (bodies: Record<string, string>, info: unknown[] = []) =>
  ({
    getAllSkillInfo: async () => info,
    getSkillContent: async (id: string) => bodies[id],
  }) as never;

/** 一个已完成轮次(4 行,约 45 字符)。 */
function turnRows(tag: string): ConversationEvent[] {
  return [
    user(`q-${tag}`),
    out(`<tool_call>${tag}</tool_call>`),
    obs(`Observation: ${tag}\n`),
    row('turn_ended', {
      status: 'completed',
      attempt: 1,
      jobId: `job_${tag}`,
    }),
  ];
}
const history = (turns: number) =>
  Array.from({ length: turns }, (_, i) => turnRows(`t${i + 1}`)).flat();

/** 在途轮次的一步(工具调用 + 结果,各约 20 字符)。 */
function stepRows(tag: string): ConversationEvent[] {
  return [out(`<tool_call>${tag}</tool_call>`), obs(`Observation: ${tag}\n`)];
}
const steps = (n: number, prefix: string) =>
  Array.from({ length: n }, (_, i) => stepRows(`${prefix}${i + 1}`)).flat();

const PREFIX: LlmMessage[] = [{ role: 'system', content: 'SYS' }];

function makeCtx(
  log: ConversationEvent[],
  context: { threshold?: number },
  prefix: LlmMessage[] = PREFIX,
): AgentRunContext {
  const config = RunConfigVO.of({
    tools: [],
    runtimeConfig: { model: {}, context },
  });
  return {
    run: new AgentRun('run_test', config),
    runId: 'run_test',
    workDir: '/tmp/workdir',
    conversationId: 'conv_test',
    signal: new AbortController().signal,
    config,
    prefix,
    log,
    projected: [],
  } as unknown as AgentRunContext;
}

function makeProjector(
  opts: {
    contextSize?: number;
    snapshot?: string;
    fail?: boolean;
    toolService?: unknown;
    skillService?: unknown;
  } = {},
) {
  const offload = vi.fn(async () => ({
    $cached: '.langvis/offload/compact__fc_1a2b3c4d',
    $size: 4096,
    $preview: '',
  }));
  const chatContent = vi.fn(
    async (_modelId: unknown, data: { messages: { content: string }[] }) => {
      if (opts.fail) throw new Error('upstream down');
      void data;
      return opts.snapshot ?? 'SNAPSHOT';
    },
  );
  const p = new RunContextProjector(
    { resolveContextSize: () => opts.contextSize } as never,
    { chatContent } as never,
    { offload } as unknown as CachePort,
    (opts.toolService ?? { resolve: () => undefined }) as never,
    (opts.skillService ??
      ({
        getAllSkillInfo: async () => [],
        getSkillContent: async () => undefined,
      } as never)) as never,
  );
  return { p, offload, chatContent };
}

type Compacted = Extract<RunEvent, { type: 'context_compacted' }>;
const contents = (messages: LlmMessage[]) =>
  messages.slice(PREFIX.length).map(m => m.content);

describe('RunContextProjector —— 视图接缝', () => {
  it('阈下:视图 = prefix + 日志投影;首 tick 无遥测,其后每 tick 报一次用量', async () => {
    const { p } = makeProjector({ contextSize: 10_000 });
    const ctx = makeCtx([...turnRows('t1'), ...turnRows('t2')], {
      threshold: 0.8,
    });

    const first = await p.project(ctx);
    expect(contents(first.messages)).toEqual([
      'q-t1',
      '<tool_call>t1</tool_call>',
      'Observation: t1\n',
      'q-t2',
      '<tool_call>t2</tool_call>',
      'Observation: t2\n',
    ]);
    expect(first.events).toEqual([]);

    ctx.log.push(...stepRows('t3'));
    const second = await p.project(ctx);
    expect(second.events.map(e => e.type)).toEqual(['loop_usage']);
    expect(second.messages.slice(0, first.messages.length)).toEqual(
      first.messages,
    );
  });

  it('历史太大(首个 tick 即越线):切在轮次边界、追加 summary 行、提问原文逐字保留、归档落盘', async () => {
    const { p, offload, chatContent } = makeProjector({
      contextSize: 2200,
      snapshot: 'STATE',
    });
    const ctx = makeCtx([...history(60), user('q-inflight')], {
      threshold: 0.8,
    });

    const view = await p.project(ctx);

    expect(view.events.map(e => e.type)).toEqual([
      'context_compacted',
      'compact',
    ]);
    const compacted = view.events[0] as Compacted;
    expect(compacted.scope).toBe('conversation');
    expect(compacted.beforeTokens).toBeGreaterThan(view.tokens);
    expect((view.events[1] as { content: string }).content).toContain('STATE');

    // summary 行追加进镜像;切点落在某个轮次的提问行上
    const summary = ctx.log.at(-1)!;
    expect(summary.type).toBe('compact');
    const { cut, archivePath } = summary.payload as Required<CompactPayload>;
    expect(ctx.log.some(e => e.type === 'user_input' && e.seq === cut)).toBe(
      true,
    );
    expect(archivePath).toBe('.langvis/offload/compact__fc_1a2b3c4d');
    expect(chatContent).toHaveBeenCalledTimes(1);
    expect(offload).toHaveBeenCalledTimes(1);

    const texts = contents(view.messages);
    expect(texts[0]).toBe((summary.payload as CompactPayload).content);
    // 被覆盖轮次的提问逐字在 summary 里;保留窗口内的轮次整轮逐字;在途提问在最末
    const coveredAsks = ctx.log
      .filter(e => e.type === 'user_input' && e.seq < cut)
      .map(e => (e.payload as { content: string }).content);
    expect(coveredAsks.length).toBeGreaterThan(10);
    for (const ask of coveredAsks) {
      expect(texts[0]).toContain(ask);
    }
    expect(texts).not.toContain('<tool_call>t1</tool_call>');
    expect(texts).toContain('<tool_call>t60</tool_call>');
    expect(texts.at(-1)).toBe('q-inflight');
    expect(view.tokens).toBeLessThan(2200);
  });

  it('阈值量的是视图而不是日志行:旧轮次只剩问答的历史,行数再多也不触发', async () => {
    // 20 轮的日志行约 950 字符(超 800 阈值);视图里只有最近两轮带工具行
    const { p } = makeProjector({ contextSize: 1000 });
    const ctx = makeCtx([...history(20), user('q-inflight')], {
      threshold: 0.8,
    });

    const view = await p.project(ctx);

    expect(view.tokens).toBeLessThan(800);
    expect(view.events).toEqual([]);
    expect(ctx.log.at(-1)!.type).toBe('user_input');
  });

  it('上个作业压缩过的会话:新作业首个 tick 按视图量,不重复压缩', async () => {
    // 未压缩的日志远超阈值;summary 之后的真实视图只有两百出头
    const log = [...history(20)];
    log.push(
      row('compact', {
        content: 'SUMMARY',
        cut: log[14 * 4]!.seq,
        archivePath: undefined,
      }),
    );
    log.push(user('q-inflight'));
    const { p } = makeProjector({ contextSize: 1000 });

    const view = await p.project(makeCtx(log, { threshold: 0.8 }));

    expect(view.tokens).toBeLessThan(800);
    expect(view.events).toEqual([]);
    expect(log.filter(e => e.type === 'compact')).toHaveLength(1);
  });

  it('本轮太长(轮内越线):切在在途轮次内部,近尾行保留、提问不重复渲染', async () => {
    const { p } = makeProjector({ contextSize: 1000 });
    const ctx = makeCtx([user('q'), ...steps(20, 's')], { threshold: 0.8 });

    const view = await p.project(ctx);

    expect((view.events[0] as Compacted).scope).toBe('turn');
    const summary = ctx.log.at(-1)!;
    const cut = (summary.payload as CompactPayload).cut!;
    expect(cut).toBeGreaterThan(1); // 不在提问行上
    const texts = contents(view.messages);
    expect(texts[0]).toBe((summary.payload as CompactPayload).content);
    expect(texts[0]).toContain('q'); // 提问原文在 summary 里
    expect(texts).not.toContain('q'); // 视图里不再单独渲染提问
    expect(texts).not.toContain('<tool_call>s1</tool_call>');
    expect(texts.at(-1)).toBe('Observation: s20\n');
  });

  it('阈值量的是完整视图:首个 tick 连前缀一起算(只看日志行的话还在阈下)', async () => {
    // 阈值 480:日志行共 479(阈下),加上 3 字符的前缀即 482(越线)
    const buildLog = () => [
      user('q1'),
      out('y'.repeat(471)),
      row('turn_ended', { status: 'completed', attempt: 1, jobId: 'j1' }),
      user('q2'),
      out('a2'),
      row('turn_ended', { status: 'completed', attempt: 1, jobId: 'j2' }),
      user('q3'),
    ];
    const { p } = makeProjector({ contextSize: 600 });
    const view = await p.project(makeCtx(buildLog(), { threshold: 0.8 }));
    expect(view.events.map(e => e.type)).toEqual([
      'context_compacted',
      'compact',
    ]);

    // 对照:没有前缀时同样的日志行不触发(另起一份日志,不带上一段压出来的 summary 行)
    const { p: bare } = makeProjector({ contextSize: 600 });
    expect(
      (await bare.project(makeCtx(buildLog(), { threshold: 0.8 }, []))).events,
    ).toEqual([]);
  });

  it('压缩点之间视图严格只追加(上一次视图是下一次的前缀)', async () => {
    const { p } = makeProjector({ contextSize: 1000 });
    const ctx = makeCtx([user('q')], { threshold: 0.8 });
    let prev = await p.project(ctx);
    for (let i = 1; i <= 3; i++) {
      ctx.log.push(...stepRows(`s${i}`));
      const next = await p.project(ctx);
      expect(next.messages.slice(0, prev.messages.length)).toEqual(
        prev.messages,
      );
      expect(next.messages.length).toBeGreaterThan(prev.messages.length);
      prev = next;
    }
  });

  it('已加载的资源不因压缩丢失:全文进保留区;summary 留下资源清单与执行账本,正文不重复进快照', async () => {
    const { p, chatContent } = makeProjector({
      contextSize: 2200,
      snapshot: 'STATE',
      skillService: skillServiceOf({ pdf: 'SKILL BODY' }, [
        {
          id: 'pdf',
          name: 'PDF',
          description: '把网页归档',
          group: 'documents',
        },
      ]),
    });
    const ctx = makeCtx(
      [
        user('q1'),
        out('<tool_call>load</tool_call>'),
        loaded('skill:pdf'),
        row('turn_ended', { status: 'completed', attempt: 1, jobId: 'j0' }),
        ...history(60),
        user('q-inflight'),
      ],
      { threshold: 0.8 },
    );

    const view = await p.project(ctx);

    expect(ctx.log.at(-1)!.type).toBe('compact');
    const texts = contents(view.messages);
    expect(texts[0]).toContain(
      '## Loaded resources\n- skill:pdf — 把网页归档 (full text is kept below)',
    );
    expect(texts[0]).toMatch(/## Execution ledger\n- bash ×\d+/);
    // 保留区夹在中间:前面是更早轮次剩下的问答,后面是最近两轮的全过程
    const zoneAt = texts.indexOf('Loaded skill:pdf\n\nSKILL BODY');
    expect(zoneAt).toBeGreaterThan(0);
    expect(texts.slice(1, zoneAt).some(t => /^q-t\d+$/.test(t))).toBe(true);
    expect(texts.slice(zoneAt + 1)).toContain('<tool_call>t60</tool_call>');
    // 快照的输入是被覆盖的历史,不含资源正文(它可重新加载,不必再压一遍)
    const snapshotInput = chatContent.mock.calls[0]![1].messages.map(
      m => m.content,
    ).join('\n');
    expect(snapshotInput).not.toContain('SKILL BODY');
  });

  it('保留区预算:窗口的一成;超出即淘汰最早加载的,至少留住最新一份,被淘汰的留重新加载提示', async () => {
    const { p } = makeProjector({
      contextSize: 30_000, // 预算 3000;阈下,不触发压缩
      skillService: skillServiceOf({
        a: 'A'.repeat(2000),
        b: 'B'.repeat(2000),
      }),
    });
    const loadTurn = (tag: string) => [
      user(`q-${tag}`),
      out(`<tool_call>load ${tag}</tool_call>`),
      loaded(`skill:${tag.toLowerCase()}`),
      row('turn_ended', { status: 'completed', attempt: 1, jobId: 'j0' }),
    ];
    const ctx = makeCtx(
      [
        ...loadTurn('A'),
        ...loadTurn('B'),
        ...turnRows('t1'),
        ...turnRows('t2'),
      ],
      { threshold: 0.8 },
    );

    const view = await p.project(ctx);

    expect(view.events.some(e => e.type === 'context_compacted')).toBe(false);
    // 变老的两轮只留问答(最终回答就是那次 load 调用),全文只在保留区出现一次
    expect(contents(view.messages)).toEqual([
      'q-A',
      '<tool_call>load A</tool_call>',
      'q-B',
      '<tool_call>load B</tool_call>',
      'Loaded skill:b\n\n' +
        'B'.repeat(2000) +
        '\n\n(No longer kept in full — reload when needed: load skill=a)',
      'q-t1',
      '<tool_call>t1</tool_call>',
      'Observation: t1\n',
      'q-t2',
      '<tool_call>t2</tool_call>',
      'Observation: t2\n',
    ]);
  });
});

describe('RunContextProjector —— 失败、冷却与溢出', () => {
  it('快照调用失败:不落行、视图不变;视图没变就冷却,再长过窗口的 5% 才重试', async () => {
    const { p, chatContent } = makeProjector({
      contextSize: 600,
      fail: true,
    });
    const ctx = makeCtx([...history(16), user('q-inflight')], {
      threshold: 0.8,
    });

    const view = await p.project(ctx);
    expect(view.events).toEqual([]);
    expect(ctx.log.some(e => e.type === 'compact')).toBe(false);
    expect(view.messages.some(m => m.content === 'q-t1')).toBe(true);

    await p.project(ctx);
    expect(chatContent).toHaveBeenCalledTimes(1); // 视图没变:冷却中

    ctx.log.push(...steps(3, 'x')); // +6 行,约 130 token,超过 600×5%
    await p.project(ctx);
    expect(chatContent).toHaveBeenCalledTimes(2); // 重试
  });

  it('视图增长不足 5% 时,日志长满 8 行才重试', async () => {
    const { p, chatContent } = makeProjector({
      contextSize: 4000,
      fail: true,
    });
    const ctx = makeCtx([...history(120), user('q-inflight')], {
      threshold: 0.8,
    });
    await p.project(ctx);
    expect(chatContent).toHaveBeenCalledTimes(1);

    ctx.log.push(...steps(3, 'x')); // +6 行,约 130 token,不到 4000×5%
    await p.project(ctx);
    expect(chatContent).toHaveBeenCalledTimes(1); // 冷却中(不足 8 行)

    ctx.log.push(...stepRows('y')); // 再 +2 行,凑满 8 行
    await p.project(ctx);
    expect(chatContent).toHaveBeenCalledTimes(2); // 重试
  });

  it('快照为空:同样不落行', async () => {
    const { p } = makeProjector({ contextSize: 600, snapshot: '  ' });
    const ctx = makeCtx([...history(16), user('q-inflight')], {
      threshold: 0.8,
    });
    const view = await p.project(ctx);
    expect(ctx.log.some(e => e.type === 'compact')).toBe(false);
    expect(view.messages.some(m => m.content === 'q-t1')).toBe(true);
  });

  it('压缩后仍超窗 → overflow:在途无产出 = 历史撑满;有产出 = 本轮撑满', async () => {
    const { p: pHuge } = makeProjector({ contextSize: 100 });
    const historyOnly = makeCtx([user('x'.repeat(300))], { threshold: 0.8 });
    const v1 = await pHuge.project(historyOnly);
    expect(v1.overflow?.seedFills).toBe(true);
    expect(v1.events.map(e => e.type)).toEqual(['text_chunk']);
    expect(v1.overflow?.text).toContain("couldn't be produced");

    const { p: pSmall } = makeProjector({ contextSize: 50 });
    const ctx = makeCtx([user('x'.repeat(50)), out('y'.repeat(80))], {
      threshold: 0.8,
    });
    const v2 = await pSmall.project(ctx);
    expect(ctx.log.at(-1)!.type).toBe('compact'); // 先尝试压缩
    expect(v2.overflow?.seedFills).toBe(false);
  });

  it('子 agent(没有提问行):整段视作一轮,越线时切在内部', async () => {
    const { p } = makeProjector({ contextSize: 60 });
    const ctx = makeCtx(steps(6, 's'), { threshold: 0.8 });
    const view = await p.project(ctx);
    expect((view.events[0] as Compacted).scope).toBe('turn');
    const texts = contents(view.messages);
    expect(texts[0]).toMatch(/\[compacted history/);
    expect(texts).not.toContain('<tool_call>s1</tool_call>');
    expect(texts.at(-1)).toBe('Observation: s6\n');
  });
});
