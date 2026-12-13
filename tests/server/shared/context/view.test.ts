import { beforeEach, describe, it, expect } from 'vitest';
import type { ConversationEvent } from '@/shared/types/conversation-event';
import type { LlmMessage } from '@/shared/types/entities';
import {
  FULL_DETAIL_TURNS,
  coveredBefore,
  projectContext,
} from '@/server/shared/context/view';

// 模型视图的契约:prefix ─ 最新 summary ─ pinned 行 ─ cut 之后的行(按轮次规则) ─ trailer(不落库)。
// 压缩点之间只追加;在途轮次就是"最近一轮",轮内轮间用同一个函数。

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

describe('projectContext —— pinned 结果', () => {
  it('被覆盖区间里的工具 schema / skill 正文每个工具留最近一次,排在 summary 之后', () => {
    const events = [
      user('q1'),
      out('<tool_call>list_tools</tool_call>'),
      obs('Observation: {schema v1}\n', 'list_tools'),
      out('<tool_call>list_tools</tool_call>'),
      obs('Observation: {schema v2}\n', 'list_tools'),
      out('<tool_call>skill_call</tool_call>'),
      obs('Observation: {skill body}\n', 'skill_call'),
      end(),
      summary('SUMMARY', 8),
      user('q2'),
    ];
    const messages = view(events);
    expect(contents(messages)).toEqual([
      'SUMMARY',
      'Observation: {schema v2}\n',
      'Observation: {skill body}\n',
      'q2',
    ]);
  });
});
