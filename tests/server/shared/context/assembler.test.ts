import { describe, it, expect } from 'vitest';
import type { ConversationEvent } from '@/shared/types/conversation-event';
import {
  projectBubbles,
  projectTurns,
} from '@/server/shared/context/assembler';

// 气泡读模型:用户看到的时间线读完整日志,summary 行不影响它(模型视图的契约见 view.test.ts)。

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
const user = (content: string) => ev('user_input', { content, files: null });
const output = (content: string, job: string) =>
  ev('assistant_output', { content }, job);
const partial = (content: string, job: string) =>
  ev('assistant_partial', { content }, job);
const ended = (job: string, status: string, reason?: string, attempt = 1) =>
  ev('turn_ended', { status, attempt, jobId: job, reason }, job);
const FINAL =
  '<tool_call><tool>response_user</tool><input><message>ok</message></input></tool_call>';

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

  it('summary 行落在提问与产出之间:气泡照常,该轮的最终回答不丢', () => {
    const bubbles = projectBubbles([
      user('q'),
      output('<tool_call>t</tool_call>', 'job_1'),
      ev('compact', { content: 'SUMMARY', cut: 3 }, 'job_1'),
      output(FINAL, 'job_1'),
      ended('job_1', 'completed'),
    ]);
    expect(bubbles.map(b => [b.role, b.status])).toEqual([
      ['user', undefined],
      ['assistant', 'completed'],
    ]);
  });

  it('turn 锚点新→旧,预览截 120', () => {
    const turns = projectTurns([user('a'), user('y'.repeat(200))]);
    expect(turns.map(t => t.userPreview)).toEqual(['y'.repeat(120), 'a']);
  });
});
