import { beforeEach, describe, it, expect, vi } from 'vitest';
import type { ConversationEvent } from '@/shared/types/conversation-event';
import type { LlmMessage } from '@/shared/types/entities';
import {
  FULL_DETAIL_TURNS,
  coveredBefore,
  projectContext,
  resourcePlacement,
} from '@/server/shared/context/view';

// 模型视图的契约:prefix ─ 最新 summary ─ 更早的轮次 ─ 保留区 ─ 最近两轮 ─ trailer(不落库)。
// 压缩点之间只追加;在途轮次就是"最近一轮",轮内轮间用同一个函数。

// 保留区的预算按 token 计:这里用内容字符数代理,预算用例才有确定性的数字。
vi.mock('@/server/utils/estimateTokens', () => ({
  estimateTokens: (msgs: { content?: string }[] | undefined) =>
    (msgs ?? []).reduce((sum, m) => sum + (m?.content?.length ?? 0), 0),
}));

let seq = 0;
function ev(
  type: ConversationEvent['type'],
  payload: unknown,
  seqOverride?: number,
): ConversationEvent {
  seq = seqOverride ?? seq + 1;
  return {
    id: `evt_${seq}`,
    conversationId: 'conv_1',
    seq,
    type,
    runId: null,
    payload: payload as ConversationEvent['payload'],
    at: new Date(0),
  };
}
const user = (content: string, files?: string) =>
  ev('user_input', { content, files: files ?? null });
const out = (content: string) => ev('assistant_output', { content });
const obs = (observation: string, tool?: string) =>
  ev('tool_result', { observation, ...(tool && { tool }) });
const end = (status = 'completed', reason?: string) =>
  ev('turn_ended', { status, attempt: 1, jobId: 'job_x', reason });
const summary = (content: string, cut?: number) =>
  ev('compact', { content, cut });

const PREFIX: LlmMessage[] = [{ role: 'system', content: 'SYS' }];
const view = (events: ConversationEvent[], trailer?: LlmMessage[]) =>
  projectContext(events, { prefix: PREFIX, trailer });
const contents = (messages: LlmMessage[]) =>
  messages.slice(PREFIX.length).map(m => m.content);

/** 每个用例从 seq 1 重新编号:用例里的 cut 用字面量 seq 表达"切在第几行"。 */
beforeEach(() => {
  seq = 0;
});

/** 一个完整轮次:提问 → 工具调用 → 结果 → 最终回答 → 终态。 */
function turn(
  q: string,
  tag: string,
  status: 'completed' | 'failed' = 'completed',
) {
  return [
    user(q),
    out(`<tool_call>${tag}</tool_call>`),
    obs(`Observation: ${tag}\n`, 'bash'),
    ...(status === 'completed' ? [out(`<final>${tag}</final>`)] : []),
    end(status, status === 'failed' ? 'boom' : undefined),
  ];
}

describe('projectContext —— 行的渲染', () => {
  it('基础形状:prefix 原样在前;提问、工具调用、工具结果、最终回答各成一条消息', () => {
    const messages = view(turn('q1', 'a'));
    expect(messages.slice(0, PREFIX.length)).toEqual(PREFIX);
    expect(contents(messages)).toEqual([
      'q1',
      '<tool_call>a</tool_call>',
      'Observation: a\n',
      '<final>a</final>',
    ]);
    // 轮次定稿是 raw(信封原文,不二次包装);工具结果以 user 身份回灌
    expect(messages[PREFIX.length + 1]).toMatchObject({
      role: 'assistant',
      raw: true,
    });
    expect(messages[PREFIX.length + 2]).toMatchObject({ role: 'user' });
  });

  it('@file 展开紧跟提问之后(单独一条 user 消息);trailer 垫在全部行之后', () => {
    const messages = view(
      [user('do it', '<file path="a.ts">…</file>')],
      [
        { role: 'user', content: '<session-context>env</session-context>' },
        { role: 'user', content: '[background] done' },
      ],
    );
    expect(contents(messages)).toEqual([
      'do it',
      '<file path="a.ts">…</file>',
      '<session-context>env</session-context>',
      '[background] done',
    ]);
  });

  it('trailer 不属任何轮次、不受 cut 影响:加行前后它始终在末尾(前缀缓存只认它之前的开头)', () => {
    const trailer: LlmMessage[] = [
      { role: 'user', content: '<session-context>v1</session-context>' },
    ];
    const log = [...turn('q1', 'a'), user('q2')];
    const before = view(log, trailer);
    log.push(out('<tool_call>b</tool_call>'));
    const after = view(log, trailer);
    expect(after.slice(0, before.length - 1)).toEqual(before.slice(0, -1));
    expect(after.at(-1)).toEqual(trailer[0]);
    // 换了一轮、环境变了:开头到最后一行日志为止逐条相同,只有末尾那块不同
    const nextJob = view(log, [
      { role: 'user', content: '<session-context>v2</session-context>' },
    ]);
    expect(nextJob.slice(0, -1)).toEqual(after.slice(0, -1));
  });

  it('子 agent 的 run 没有提问行:产出行照常渲染', () => {
    const messages = view([
      out('<tool_call>a</tool_call>'),
      obs('Observation: a\n', 'bash'),
    ]);
    expect(contents(messages)).toEqual([
      '<tool_call>a</tool_call>',
      'Observation: a\n',
    ]);
  });

  it('没有产出的旧轮次给一条终态说明;有半截用半截', () => {
    // 失败轮次之后还有两轮,它才算"更早的轮次"(最近两轮留全过程)
    const failed = [
      user('q'),
      end('failed', 'context overflow'),
      ...turn('q2', 'b'),
      user('q3'),
    ];
    expect(contents(view(failed))).toEqual([
      'q',
      '[Generation failed: context overflow]',
      'q2',
      '<tool_call>b</tool_call>',
      'Observation: b\n',
      '<final>b</final>',
      'q3',
    ]);
    const interrupted = [
      user('q'),
      ev('assistant_partial', { content: 'half' }),
      end('interrupted', 'lease'),
      ...turn('q2', 'b'),
      user('q3'),
    ];
    expect(contents(view(interrupted))).toEqual([
      'q',
      'half',
      'q2',
      '<tool_call>b</tool_call>',
      'Observation: b\n',
      '<final>b</final>',
      'q3',
    ]);
  });
});

describe('projectContext —— 轮次规则', () => {
  it(`最近 ${FULL_DETAIL_TURNS} 轮全过程,更早的只留提问和最终回答`, () => {
    const events = [...turn('q1', 'a'), ...turn('q2', 'b'), ...turn('q3', 'c')];
    const messages = view(events);
    // 三轮都可见:q1 已是"更早的轮次" → 只留问答
    expect(contents(messages)).toEqual([
      'q1',
      '<final>a</final>',
      'q2',
      '<tool_call>b</tool_call>',
      'Observation: b\n',
      '<final>b</final>',
      'q3',
      '<tool_call>c</tool_call>',
      'Observation: c\n',
      '<final>c</final>',
    ]);
  });

  it('在途轮次就是最近一轮:提问 + 已产出行;追加行前后视图严格只追加', () => {
    const log = [...turn('q1', 'a'), user('q2')];
    const before = view(log);
    expect(contents(before).slice(-1)).toEqual(['q2']);

    log.push(out('<tool_call>b</tool_call>'), obs('Observation: b\n', 'bash'));
    const after = view(log);
    expect(after.slice(0, before.length)).toEqual(before);
    expect(contents(after).slice(before.length - PREFIX.length)).toEqual([
      '<tool_call>b</tool_call>',
      'Observation: b\n',
    ]);
  });

  it('新一轮开始:上一轮保留全过程,前前轮降为问答(有界改写,每次只动一轮)', () => {
    const twoTurns = view([...turn('q1', 'a'), ...turn('q2', 'b')]);
    expect(contents(twoTurns)).toContain('Observation: a\n');

    const threeTurns = view([
      ...turn('q1', 'a'),
      ...turn('q2', 'b'),
      user('q3'),
    ]);
    expect(contents(threeTurns)).not.toContain('Observation: a\n');
    expect(contents(threeTurns)).toContain('q1');
    expect(contents(threeTurns)).toContain('<final>a</final>');
    expect(contents(threeTurns)).toContain('Observation: b\n');
  });
});

describe('projectContext —— summary 行与 cut', () => {
  it('旧的会话环境行(context)不再进视图:会话环境由前缀现算提供', () => {
    const messages = view([
      ev('context', { content: '<session-context>stale</session-context>' }),
      ...turn('q1', 'a'),
    ]);
    expect(contents(messages)).toEqual([
      'q1',
      '<tool_call>a</tool_call>',
      'Observation: a\n',
      '<final>a</final>',
    ]);
  });

  it('summary 覆盖其前的行;cut 之后的行照常渲染', () => {
    const events = [
      ...turn('q1', 'a'),
      summary('SUMMARY', undefined), // 旧行:没有 cut → 覆盖到自身为止
      ...turn('q2', 'b'),
    ];
    const messages = view(events);
    expect(contents(messages)).toEqual([
      'SUMMARY',
      'q2',
      '<tool_call>b</tool_call>',
      'Observation: b\n',
      '<final>b</final>',
    ]);
  });

  it('历史太大(轮间压缩):cut 落在轮次边界,被保留的轮次逐字、在途提问在最末', () => {
    const events = [
      ...turn('q1', 'a'),
      ...turn('q2', 'b'),
      ...turn('q3', 'c'),
      summary('SUMMARY', /* seq of q3 */ 11),
      user('q4'),
    ];
    const messages = view(events);
    expect(contents(messages)).toEqual([
      'SUMMARY',
      'q3',
      '<tool_call>c</tool_call>',
      'Observation: c\n',
      '<final>c</final>',
      'q4',
    ]);
  });

  it('本轮太长(轮内压缩):summary 落在提问与产出之间,其后的产出仍属该轮;提问不重复渲染', () => {
    const events = [
      ...turn('q1', 'a'),
      user('q2'),
      out('<tool_call>old</tool_call>'),
      obs('Observation: old\n', 'bash'),
      summary('SUMMARY', /* summary 自身是 seq 9,其后产出从 seq 10 起 */ 10),
      out('<tool_call>new</tool_call>'),
      obs('Observation: new\n', 'bash'),
    ];
    const messages = view(events);
    expect(contents(messages)).toEqual([
      'SUMMARY',
      '<tool_call>new</tool_call>',
      'Observation: new\n',
    ]);
  });

  it('轮内压缩的那轮完成后、新一轮开始:仍显示它的后半段(含最终回答),提问在 summary 里', () => {
    const events = [
      user('q1'),
      out('<tool_call>old</tool_call>'),
      summary('SUMMARY', 3),
      out('<final>answer-1</final>'),
      end(),
      user('q2'),
      out('<tool_call>c</tool_call>'),
    ];
    const messages = view(events);
    expect(contents(messages)).toEqual([
      'SUMMARY',
      '<final>answer-1</final>',
      'q2',
      '<tool_call>c</tool_call>',
    ]);
  });

  it('rewind 删掉 summary 行后渲染自动回退(没有 summary 就全量渲染)', () => {
    const withSummary = [...turn('q1', 'a'), summary('SUMMARY')];
    expect(contents(view(withSummary))).toEqual(['SUMMARY']);
    expect(
      contents(view(withSummary.filter(e => e.type !== 'compact'))),
    ).toContain('q1');
  });

  it('只认最新一条 summary;coveredBefore 给出渲染起点', () => {
    const events = [
      ...turn('q1', 'a'),
      summary('S1'),
      ...turn('q2', 'b'),
      summary('S2', 8),
      user('q3'),
    ];
    expect(coveredBefore(events)).toBe(8);
    const messages = view(events);
    expect(contents(messages)[0]).toBe('S2');
    expect(contents(messages)).not.toContain('S1');
    expect(coveredBefore([])).toBe(Number.NEGATIVE_INFINITY);
  });
});

describe('projectContext —— 已加载资源与保留区', () => {
  const loaded = (handle: string) => ev('resource', { handle });
  const bodies: Record<string, string> = {
    'skill:pdf': 'PDF BODY',
    'tool:doc': '### doc\nDOC SCHEMA',
  };
  const withResources = (
    events: ConversationEvent[],
    budgetTokens = 10_000,
    resolve: (handle: string) => string | undefined = handle => bodies[handle],
  ) =>
    projectContext(events, {
      prefix: PREFIX,
      resources: { resolve, budgetTokens },
    });
  /** 一轮里加载一份资源并收尾。 */
  const loadTurn = (q: string, handle: string) => [
    user(q),
    out('<tool_call>load</tool_call>'),
    loaded(handle),
    out(`<final>${q}-done</final>`),
    end(),
  ];

  it('加载当步:正文作为这一步的结果原位出现在末尾,之前的视图原封不动(轮内只追加)', () => {
    const log = [...turn('q1', 'a'), user('q2')];
    const before = view(log);
    log.push(out('<tool_call>load</tool_call>'), loaded('skill:pdf'));
    const after = withResources(log);
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after.slice(before.length).map(m => m.content)).toEqual([
      '<tool_call>load</tool_call>',
      'Loaded skill:pdf\n\nPDF BODY',
    ]);
  });

  it('那一轮变老(退出最近两轮):正文迁入保留区,排在更早轮次之后、最近两轮之前', () => {
    const messages = withResources([
      ...loadTurn('q1', 'skill:pdf'),
      ...turn('q2', 'b'),
      ...turn('q3', 'c'),
    ]);
    expect(contents(messages)).toEqual([
      'q1',
      '<final>q1-done</final>',
      'Loaded skill:pdf\n\nPDF BODY',
      'q2',
      '<tool_call>b</tool_call>',
      'Observation: b\n',
      '<final>b</final>',
      'q3',
      '<tool_call>c</tool_call>',
      'Observation: c\n',
      '<final>c</final>',
    ]);
  });

  it('压缩把加载记录覆盖掉之后全文仍在:按首次加载先后排在 summary 之后,原位不再出现', () => {
    const events = [
      ...loadTurn('q1', 'skill:pdf'),
      ...loadTurn('q2', 'tool:doc'),
      summary('SUMMARY', /* q3 的 seq */ 11),
      user('q3'),
    ];
    const messages = withResources(events);
    // 保留区是紧随 summary 的一条消息,里面按首次加载先后排
    expect(contents(messages)).toEqual([
      'SUMMARY',
      'Loaded skill:pdf\n\nPDF BODY\n\nLoaded tool:doc\n\n### doc\nDOC SCHEMA',
      'q3',
    ]);
    expect(
      resourcePlacement(events, {
        prefix: [],
        resources: { resolve: h => bodies[h], budgetTokens: 10_000 },
      }),
    ).toEqual({
      kept: ['skill:pdf', 'tool:doc'],
      evicted: [],
      inPlace: [],
    });
  });

  it('预算:从最新往回留,超出即淘汰最早加载的;至少留住最新一份,被淘汰的留一行重新加载提示', () => {
    const events = [
      ...loadTurn('q1', 'skill:a'),
      ...loadTurn('q2', 'skill:b'),
      ...loadTurn('q3', 'skill:c'),
      ...turn('q4', 'd'),
      user('q5'),
    ];
    const body = (handle: string) => handle.slice(-1)!.toUpperCase();
    // 每份 "Loaded skill:x\n\nX" 18 字符;预算 40 留得下最新的两份
    const zone = withResources(events, 40, body).find(m =>
      m.content.startsWith('Loaded skill:'),
    )!;
    expect(zone.content).toBe(
      [
        'Loaded skill:b\n\nB',
        'Loaded skill:c\n\nC',
        '(No longer kept in full — reload when needed: load skill=a)',
      ].join('\n\n'),
    );
    // 预算再小也留住最新的一份
    const tiny = withResources(events, 1, body).find(m =>
      m.content.startsWith('Loaded skill:'),
    )!;
    expect(tiny.content).toBe(
      'Loaded skill:c\n\nC\n\n(No longer kept in full — reload when needed: load skill=a, load skill=b)',
    );
  });

  it('资源已不存在(技能被删):留一行说明,不报错', () => {
    const messages = withResources(
      loadTurn('q1', 'skill:gone'),
      10_000,
      () => undefined,
    );
    expect(contents(messages)).toContain(
      'Loaded skill:gone\n\n[no longer available]',
    );
  });
});
