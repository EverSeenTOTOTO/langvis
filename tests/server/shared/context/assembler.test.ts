import { describe, it, expect, vi } from 'vitest';
import type { ConversationEvent } from '@/shared/types/conversation-event';
import {
  assembleContext,
  assembleSeed,
  projectBubbles,
  projectTurns,
} from '@/server/shared/context/assembler';

// estimateTokens 用内容字符数代理（确定性、可控）。
vi.mock('@/server/utils/estimateTokens', () => ({
  estimateTokens: (msgs: { content?: string }[] | undefined) =>
    (msgs ?? []).reduce((s, m) => s + (m?.content?.length ?? 0), 0),
}));

let seq = 0;
function ev(
  type: ConversationEvent['type'],
  payload: unknown,
  extra: Partial<ConversationEvent> = {},
): ConversationEvent {
  return {
    id: `evt_${type}_${++seq}`,
    conversationId: 'conv_1',
    seq,
    type,
    payload: payload as ConversationEvent['payload'],
    runId: null,
    parentRunId: null,
    at: new Date(0),
    ...extra,
  };
}
const user = (content: string, files?: string) =>
  ev('user_input', { content, files: files ?? null });
const output = (content: string, runId: string) =>
  ev('assistant_output', { content }, { runId });
const obs = (observation: string, runId: string) =>
  ev('tool_result', { observation }, { runId });
const started = (runId: string) => ev('run_started', {}, { runId });
const ended = (runId: string, status = 'completed', reason?: string) =>
  ev('run_ended', { status, reason }, { runId });

const unwrap = (c: string) => `U(${c})`;
const BIG = 128_000;

describe('assembleContext — 跨轮 LLM 上下文投影', () => {
  it('context 前缀 + 旧 turn summary 视图(末条输出经 unwrap)', () => {
    const events = [
      ev('context', { content: 'session-context' }),
      user('q0'),
      started('run_0'),
      output('<envelope>final-a</envelope>', 'run_0'),
      ended('run_0'),
    ];

    const out = assembleContext(events);

    expect(out).toEqual([
      { role: 'user', content: 'session-context' },
      { role: 'user', content: 'q0' },
      { role: 'assistant', content: '<envelope>final-a</envelope>', raw: true },
    ]);
  });

  it('末 run 预算内 → detail 视图:轮次逐字(raw)、终稿不重复出现', () => {
    const events = [
      user('q1'),
      started('run_1'),
      output('<tool_call>t1</tool_call>', 'run_1'),
      obs('Observation: ok\n', 'run_1'),
      output('<response_user>final</response_user>', 'run_1'),
      ended('run_1'),
    ];

    const out = assembleContext(events, { contextSize: BIG });

    expect(out).toEqual([
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: '<tool_call>t1</tool_call>', raw: true },
      { role: 'user', content: 'Observation: ok\n' },
      {
        role: 'assistant',
        content: '<response_user>final</response_user>',
        raw: true,
      },
    ]);
  });

  it('轮次超预算 → 整 run 降 summary(unwrap 终稿)', () => {
    const events = [
      user('q1'),
      started('run_1'),
      output('x'.repeat(10_000), 'run_1'),
      ended('run_1'),
    ];

    const out = assembleContext(events, { contextSize: 1000 });

    expect(out).toEqual([
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: 'x'.repeat(10_000), raw: true },
    ]);
  });

  it('run_snapshot 后的 detail 视图:快照作前缀,其前轮次被吸收', () => {
    const events = [
      user('q1'),
      started('run_1'),
      output('old-round', 'run_1'),
      obs('old-obs', 'run_1'),
      ev('run_snapshot', { content: 'SNAP' }, { runId: 'run_1' }),
      output('new-round', 'run_1'),
      obs('new-obs', 'run_1'),
      ended('run_1'),
    ];

    const out = assembleContext(events, { contextSize: BIG });

    expect(out).toEqual([
      { role: 'user', content: 'q1' },
      { role: 'user', content: 'SNAP' },
      { role: 'assistant', content: 'new-round', raw: true },
      { role: 'user', content: 'new-obs' },
    ]);
  });

  it('最新 compact 覆盖其前历史;其前 context 前缀保留', () => {
    const events = [
      ev('context', { content: 'session-context' }),
      user('old q'),
      started('run_0'),
      output('old final', 'run_0'),
      ended('run_0'),
      ev('compact', { content: 'SUMMARY-C' }),
      user('q1'),
      started('run_1'),
      output('new final', 'run_1'),
      ended('run_1'),
    ];

    const out = assembleContext(events, { contextSize: BIG });

    // compact 前的 turn 被覆盖;q1 turn 的 run 是末 run → detail 视图(逐字,不经 unwrap)
    expect(out.map(m => m.content)).toEqual([
      'session-context',
      'SUMMARY-C',
      'q1',
      'new final',
    ]);
  });

  it('子 run 事件(parentRunId)对会话层不可见', () => {
    const events = [
      user('q1'),
      started('run_1'),
      output('child round', 'run_2'), // 子 run 轮次
      ev(
        'tool_result',
        { observation: 'child obs' },
        { runId: 'run_2', parentRunId: 'run_1' },
      ),
      output('final', 'run_1'),
      ended('run_1'),
    ];

    const out = assembleContext(events, { contextSize: BIG });

    expect(out.some(m => m.content === 'child round')).toBe(false);
    expect(out.some(m => m.content === 'child obs')).toBe(false);
  });

  it('失败/取消的空转 → 终态 reason 作 assistant 内容', () => {
    const events = [
      user('q1'),
      started('run_1'),
      ended('run_1', 'failed', 'LLM blew up'),
    ];

    const out = assembleContext(events);

    expect(out).toEqual([
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: 'LLM blew up' },
    ]);
  });

  it('files 展开随 user 输入发出;无 contextSize → 恒 summary', () => {
    const events = [
      user('read @file', '@file → 展开内容'),
      started('run_1'),
      output('final', 'run_1'),
      ended('run_1'),
    ];

    const out = assembleContext(events);

    expect(out.map(m => m.content)).toEqual([
      'read @file',
      '@file → 展开内容',
      'final',
    ]);
    expect(out[2]).toMatchObject({ raw: true });
  });
});

describe('assembleSeed — agent 种子', () => {
  it('前缀 [system, <today>, context...] 且 base 覆盖之', () => {
    const events = [
      ev('context', { content: 'session-context' }),
      user('q1'),
      started('run_1'),
      output('final', 'run_1'),
      ended('run_1'),
    ];

    const { messages, base } = assembleSeed(events, {
      systemPrompt: 'SYS',
      today: '2026-11-09',
    });

    expect(messages[0]).toEqual({ role: 'system', content: 'SYS' });
    expect(messages[1]).toEqual({
      role: 'user',
      content: '<today>2026-11-09</today>',
    });
    expect(messages[2]).toEqual({ role: 'user', content: 'session-context' });
    expect(base).toBe(3);
    expect(messages.slice(base).map(m => m.content)).toEqual(['q1', 'final']);
  });
});

describe('projectBubbles / projectTurns — 读模型', () => {
  it('全量时间线(含 compact 前的 turn);user 气泡 id=turn 锚', () => {
    const events = [
      user('old q'),
      started('run_0'),
      output('<e>old final</e>', 'run_0'),
      ended('run_0'),
      ev('compact', { content: 'C' }),
      user('q1'),
      started('run_1'),
      output('<e>new final</e>', 'run_1'),
      ended('run_1'),
    ];

    const bubbles = projectBubbles(events, { unwrap });

    expect(bubbles.map(b => [b.role, b.content])).toEqual([
      ['user', 'old q'],
      ['assistant', 'U(<e>old final</e>)'],
      ['user', 'q1'],
      ['assistant', 'U(<e>new final</e>)'],
    ]);
    expect(bubbles[0]!.id.startsWith('evt_user_input')).toBe(true);
  });

  it('空转(无输出有终态)→ reason 气泡;无终态(崩溃未扫)→ 无 assistant 气泡', () => {
    const failed = [
      user('q1'),
      started('run_1'),
      ended('run_1', 'cancelled', 'user aborted'),
      user('q2'),
      started('run_2'), // 无终态:boot sweep 前
    ];
    const bubbles = projectBubbles(failed);

    expect(bubbles.map(b => [b.role, b.content])).toEqual([
      ['user', 'q1'],
      ['assistant', 'user aborted'],
      ['user', 'q2'],
    ]);
  });

  it('turn 锚点新→旧,预览截断 120', () => {
    const long = 'y'.repeat(200);
    const turns = projectTurns([user('a'), user(long), user('b')]);
    expect(turns.map(t => t.userPreview)).toEqual(['b', 'y'.repeat(120), 'a']);
  });
});
