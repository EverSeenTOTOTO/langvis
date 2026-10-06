import { describe, it, expect } from 'vitest';
import { Role } from '@/shared/entities/Message';
import type { Message } from '@/shared/types/entities';
import {
  projectToLlmMessages,
  RECONSTRUCTED_HEAD_CHARS,
} from '@/server/modules/conversation/application/service/history-projection';

let n = 0;
function makeMessage(
  role: Role,
  content: string,
  meta?: Record<string, unknown>,
  agentRunId?: string,
): Message {
  return {
    id: `msg_${++n}`,
    role,
    content,
    attachments: null,
    meta: meta ?? null,
    agentRunId: agentRunId ?? null,
    createdAt: new Date(),
    conversationId: 'conv_1',
  };
}

const round = (
  kind: 'run_action' | 'run_observation',
  content: string,
  runId: string,
) =>
  makeMessage(
    kind === 'run_action' ? Role.ASSIST : Role.USER,
    content,
    { kind },
    runId,
  );

const BIG = 128_000;

describe('history-projection — 读时投影（detail / summary 视图）', () => {
  it('无轮次行的旧 turn：summary 视图（占位行终稿内容）', () => {
    const history = [
      makeMessage(Role.SYSTEM, 'sys'),
      makeMessage(Role.USER, 'hidden context', { kind: 'context' }),
      makeMessage(Role.USER, 'q0'),
      makeMessage(Role.ASSIST, 'a0', undefined, 'run_0'),
    ];

    const out = projectToLlmMessages(history, BIG);

    expect(out.map(m => m.role)).toEqual([
      'system',
      'user',
      'user',
      'assistant',
    ]);
    expect(out.find(m => m.role === 'assistant')!.content).toBe('a0');
  });

  it('末 run 预算内 → detail 视图：轮次逐字（raw 信封免包装）、placeholder 跳过、旧 turn 仍 summary', () => {
    const history = [
      makeMessage(Role.SYSTEM, 'sys'),
      makeMessage(Role.USER, 'q0'),
      makeMessage(Role.ASSIST, 'a0', undefined, 'run_0'),
      makeMessage(Role.USER, 'q1'),
      makeMessage(Role.ASSIST, 'final answer', { summary: 'S1' }, 'run_1'),
      round('run_action', '<tool_call>t1</tool_call>', 'run_1'),
      round('run_observation', 'Observation: ok\n', 'run_1'),
      round('run_action', '<tool_call>response_user</tool_call>', 'run_1'),
    ];

    const out = projectToLlmMessages(history, BIG);

    expect(out).toEqual([
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'q0' },
      { role: 'assistant', content: 'a0' },
      // detail turn：user → 轮次行逐字；placeholder 'final answer' 不出现（终稿在末轮信封内）
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: '<tool_call>t1</tool_call>', raw: true },
      { role: 'user', content: 'Observation: ok\n' },
      {
        role: 'assistant',
        content: '<tool_call>response_user</tool_call>',
        raw: true,
      },
    ]);
  });

  it('轮次超预算 → 整 run 降 summary（placeholder 出场，轮次行全部跳过）', () => {
    const history = [
      makeMessage(Role.USER, 'q1'),
      makeMessage(Role.ASSIST, 'final', undefined, 'run_1'),
      round('run_action', 'x'.repeat(10_000), 'run_1'),
    ];

    const out = projectToLlmMessages(history, 1000); // 10000 字符 ≫ 0.5×1000 预算

    expect(out.map(m => m.content)).toEqual(['q1', 'final']);
  });

  it('contextSize 缺失 → 不展开 detail（安全默认 summary）', () => {
    const history = [
      makeMessage(Role.USER, 'q1'),
      makeMessage(Role.ASSIST, 'final', undefined, 'run_1'),
      round('run_action', 'envelope', 'run_1'),
    ];

    const out = projectToLlmMessages(history);

    expect(out.map(m => m.content)).toEqual(['q1', 'final']);
  });

  it('最新 compact C 之前的历史全部跳过，C 内容作前缀', () => {
    const history = [
      makeMessage(Role.SYSTEM, 'sys'),
      makeMessage(Role.USER, 'old q'),
      makeMessage(Role.ASSIST, 'old a'),
      makeMessage(Role.USER, 'SUMMARY-C', { kind: 'compact' }),
      makeMessage(Role.USER, 'q1'),
      makeMessage(Role.ASSIST, 'final', undefined, 'run_1'),
      round('run_action', 'envelope', 'run_1'),
    ];

    const out = projectToLlmMessages(history, BIG);

    expect(out.map(m => m.content)).toEqual([
      'sys',
      'SUMMARY-C',
      'q1',
      'envelope',
    ]);
  });

  it('已重构 USER 行 summary 视图截头；files 合成行两种视图都全文发出', () => {
    const history = [
      makeMessage(Role.USER, 'y'.repeat(600), { reconstructed: true }),
      makeMessage(Role.ASSIST, 'a0', undefined, 'run_0'),
      makeMessage(Role.USER, 'q1'),
      makeMessage(Role.USER, '@file expansion', { kind: 'files' }),
      makeMessage(Role.ASSIST, 'final', undefined, 'run_1'),
      round('run_action', 'envelope', 'run_1'),
    ];

    const out = projectToLlmMessages(history, BIG); // 末 run 预算内 → q1 turn 走 detail

    const reconstructed = out.find(m => m.content.startsWith('y'.repeat(20)))!;
    expect(reconstructed.content).toBe(
      'y'.repeat(RECONSTRUCTED_HEAD_CHARS) +
        '\n[…truncated: earlier message body omitted to fit context…]\n',
    );
    // files 归 q1 turn 全文可见；detail 视图 placeholder 仍跳过
    expect(out.some(m => m.content === '@file expansion')).toBe(true);
    expect(out.some(m => m.content === 'envelope')).toBe(true);
    expect(out.some(m => m.content === 'final')).toBe(false);
  });
});
