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
  runId: string | null = null,
): ConversationEvent {
  return {
    id: `evt_${++seq}`,
    conversationId: 'conv_1',
    seq,
    type,
    runId,
    payload: payload as ConversationEvent['payload'],
    at: new Date(0),
  };
}
const user = (content: string, files?: string) =>
  ev('user_input', { content, files: files ?? null });
const output = (content: string, job: string) =>
  ev('assistant_output', { content }, job);
const obs = (observation: string, job: string) =>
  ev('tool_result', { observation }, job);
const partial = (content: string, job: string) =>
  ev('assistant_partial', { content }, job);
const ended = (job: string, status: string, reason?: string, attempt = 1) =>
  ev('turn_ended', { status, attempt, jobId: job, reason }, job);

const BIG = 128_000;
const FINAL =
  '<tool_call><tool>response_user</tool><input><message>ok</message></input></tool_call>';

describe('assembleContext —— LLM 上下文投影', () => {
  it('context 前缀 + 已完成 turn 的 summary 视图(末轮信封原文 raw)', () => {
    const out = assembleContext([
      ev('context', { content: 'session-context' }),
      user('q0'),
      output('<tool_call>t0</tool_call>', 'job_0'),
      ended('job_0', 'completed'),
    ]);
    expect(out).toEqual([
      { role: 'user', content: 'session-context' },
      { role: 'user', content: 'q0' },
      { role: 'assistant', content: '<tool_call>t0</tool_call>', raw: true },
    ]);
  });

  it('末个已完成 turn 预算内 → detail 视图:该 attempt 的轮次逐字', () => {
    const out = assembleContext(
      [
        user('q1'),
        output('<tool_call>t1</tool_call>', 'job_1'),
        obs('Observation: ok\n', 'job_1'),
        output(FINAL, 'job_1'),
        ended('job_1', 'completed'),
      ],
      { contextSize: BIG },
    );
    expect(out.map(m => m.content)).toEqual([
      'q1',
      '<tool_call>t1</tool_call>',
      'Observation: ok\n',
      FINAL,
    ]);
  });

  it('轮次超预算 → 整 turn 降 summary', () => {
    const out = assembleContext(
      [
        user('q1'),
        output('x'.repeat(10_000), 'job_1'),
        obs('o', 'job_1'),
        output(FINAL, 'job_1'),
        ended('job_1', 'completed'),
      ],
      { contextSize: 1000 },
    );
    expect(out.map(m => m.content)).toEqual(['q1', FINAL]);
  });

  it('run_snapshot 后的 detail 视图:快照作前缀,其前轮次被吸收', () => {
    const out = assembleContext(
      [
        user('q1'),
        output('old-round', 'job_1'),
        obs('old-obs', 'job_1'),
        ev('run_snapshot', { content: 'SNAP' }, 'job_1'),
        output('new-round', 'job_1'),
        obs('new-obs', 'job_1'),
        ended('job_1', 'completed'),
      ],
      { contextSize: BIG },
    );
    expect(out.map(m => m.content)).toEqual([
      'q1',
      'SNAP',
      'new-round',
      'new-obs',
    ]);
  });

  it('最新 compact 覆盖其前历史;context 前缀保留', () => {
    const out = assembleContext([
      ev('context', { content: 'ctx' }),
      user('old q'),
      output('old final', 'job_0'),
      ended('job_0', 'completed'),
      ev('compact', { content: 'SUMMARY-C' }),
      user('q1'),
      output('new final', 'job_1'),
      ended('job_1', 'completed'),
    ]);
    expect(out.map(m => m.content)).toEqual([
      'ctx',
      'SUMMARY-C',
      'q1',
      'new final',
    ]);
  });

  it('未完成 turn:有半截用半截(纯文本),没有则给明确的终态说明', () => {
    const withPartial = assembleContext([
      user('q1'),
      output('<tool_call>t</tool_call>', 'job_1'),
      partial('half ans', 'job_1'),
      ended('job_1', 'interrupted', 'worker lease expired'),
    ]);
    expect(withPartial.map(m => m.content)).toEqual(['q1', 'half ans']);
    expect(withPartial[1]).not.toHaveProperty('raw');

    const noPartial = assembleContext([
      user('q2'),
      ended('job_2', 'failed', 'context overflow'),
    ]);
    expect(noPartial[1]!.content).toBe('[Generation failed: context overflow]');
  });

  it('重试:最新 attempt 胜出——上下文只含 attempt 2 的产出', () => {
    const out = assembleContext([
      user('q1'),
      output('stale round', 'job_1'),
      partial('stale half', 'job_1'),
      ended('job_1', 'interrupted', 'x', 1),
      output('fresh final', 'job_2'),
      ended('job_2', 'completed', undefined, 2),
    ]);
    expect(out.map(m => m.content)).toEqual(['q1', 'fresh final']);
  });

  it('在途 turn 只出 user 输入(含 files 展开);刚起跑(尚无产出行)同理', () => {
    const running = assembleContext([
      user('do it', '@file body'),
      output('r', 'job_1'),
    ]);
    expect(running.map(m => m.content)).toEqual(['do it', '@file body']);
    const justStarted = assembleContext([user('later')]);
    expect(justStarted.map(m => m.content)).toEqual(['later']);
  });

  it('assembleSeed:前缀 [system, <today>, context...] 由 base 覆盖', () => {
    const { messages, base } = assembleSeed(
      [
        ev('context', { content: 'ctx' }),
        user('q1'),
        output('a', 'job_1'),
        ended('job_1', 'completed'),
      ],
      { systemPrompt: 'SYS', today: '2026-12-12' },
    );
    expect(messages[0]).toEqual({ role: 'system', content: 'SYS' });
    expect(messages[1]!.content).toBe('<today>2026-12-12</today>');
    expect(messages[2]!.content).toBe('ctx');
    expect(base).toBe(3);
    expect(messages.slice(base).map(m => m.content)).toEqual(['q1', 'a']);
  });
});

describe('projectBubbles / projectTurns —— 快照读模型', () => {
  const unwrap = (c: string) => `U(${c})`;

  it('已完成 turn:user + 解信封终稿(status=completed)', () => {
    const bubbles = projectBubbles(
      [user('q'), output(FINAL, 'job_1'), ended('job_1', 'completed')],
      { unwrap },
    );
    expect(bubbles).toEqual([
      {
        id: bubbles[0]!.id,
        role: 'user',
        content: 'q',
        createdAt: new Date(0),
      },
      {
        id: bubbles[1]!.id,
        role: 'assistant',
        content: `U(${FINAL})`,
        createdAt: new Date(0),
        status: 'completed',
      },
    ]);
  });

  it('中断 turn:半截文本气泡(partial 标记);无半截则终态原因', () => {
    const withPartial = projectBubbles([
      user('q'),
      partial('half', 'job_1'),
      ended('job_1', 'interrupted', 'lease'),
    ]);
    expect(withPartial[1]).toMatchObject({
      role: 'assistant',
      content: 'half',
      status: 'interrupted',
      partial: true,
    });

    const noPartial = projectBubbles([
      user('q'),
      ended('job_1', 'failed', 'boom'),
    ]);
    expect(noPartial[1]).toMatchObject({
      role: 'assistant',
      content: 'boom',
      status: 'failed',
    });
  });

  it('在途 turn:只有带 status 的 user 气泡——assistant 侧交给流渲染', () => {
    const running = projectBubbles([user('q'), output('r', 'job_1')]);
    expect(running).toHaveLength(1);
    expect(running[0]).toMatchObject({ role: 'user', status: 'running' });
    const justStarted = projectBubbles([user('q2')]);
    expect(justStarted[0]).toMatchObject({ role: 'user', status: 'running' });
  });

  it('重试 turn 的气泡取最新 attempt', () => {
    const bubbles = projectBubbles(
      [
        user('q'),
        partial('stale', 'job_1'),
        ended('job_1', 'interrupted', 'x', 1),
        output(FINAL, 'job_2'),
        ended('job_2', 'completed', undefined, 2),
      ],
      { unwrap },
    );
    expect(bubbles[1]).toMatchObject({
      content: `U(${FINAL})`,
      status: 'completed',
    });
  });

  it('turn 锚点新→旧,预览截 120', () => {
    const turns = projectTurns([user('a'), user('y'.repeat(200))]);
    expect(turns.map(t => t.userPreview)).toEqual(['y'.repeat(120), 'a']);
  });
});
