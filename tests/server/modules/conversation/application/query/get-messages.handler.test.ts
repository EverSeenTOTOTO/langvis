import { describe, it, expect, vi } from 'vitest';
import { GetMessagesHandler } from '@/server/modules/conversation/application/query/get-messages.handler';
import { GetMessagesQuery } from '@/server/modules/conversation/contracts';
import type { ConversationEventRepositoryPort } from '@/server/modules/conversation/domain/port/conversation-event.repository.port';

function ev(
  id: string,
  seq: number,
  type: string,
  payload: unknown,
  extra: Record<string, unknown> = {},
) {
  return {
    id,
    conversationId: 'conv_1',
    seq,
    type,
    runId: null,
    parentRunId: null,
    payload,
    at: new Date(0),
    ...extra,
  };
}

function makeRepo(events: unknown[]) {
  return {
    findByConversationId: vi.fn(async () => events),
  } as unknown as ConversationEventRepositoryPort;
}

describe('GetMessagesHandler —— 事件日志 → 气泡读模型', () => {
  it('user_input→user 气泡;终稿解信封→assistant 气泡;context/轮次不冒泡', async () => {
    const events = [
      ev('e1', 1, 'context', { content: 'session-context' }),
      ev('e2', 2, 'user_input', { content: 'hi', files: null }),
      ev('e3', 3, 'run_started', {}, { runId: 'run_1' }),
      ev(
        'e4',
        4,
        'assistant_output',
        { content: 'not final' },
        { runId: 'run_1' },
      ),
      ev(
        'e5',
        5,
        'tool_result',
        { observation: 'Observation: ok' },
        { runId: 'run_1' },
      ),
      ev(
        'e6',
        6,
        'assistant_output',
        { content: '<message>hello &amp; hi</message>' },
        { runId: 'run_1' },
      ),
      ev('e7', 7, 'run_ended', { status: 'completed' }, { runId: 'run_1' }),
    ];
    const handler = new GetMessagesHandler(makeRepo(events));

    const result = await handler.execute(new GetMessagesQuery('conv_1'));

    expect(result.map(b => [b.role, b.content])).toEqual([
      ['user', 'hi'],
      ['assistant', 'hello & hi'], // 末条输出解信封+实体解码
    ]);
    expect(result[0]!.id).toBe('e2');
    expect(result[1]!.id).toBe('e6');
  });

  it('非终稿信封无 <message> 标签 → 原样透出(不误吞)', async () => {
    const events = [
      ev('e1', 1, 'user_input', { content: 'q' }),
      ev('e2', 2, 'run_started', {}, { runId: 'run_1' }),
      ev(
        'e3',
        3,
        'assistant_output',
        { content: 'plain text answer' },
        { runId: 'run_1' },
      ),
      ev('e4', 4, 'run_ended', { status: 'completed' }, { runId: 'run_1' }),
    ];
    const handler = new GetMessagesHandler(makeRepo(events));

    const result = await handler.execute(new GetMessagesQuery('conv_1'));

    expect(result[1]!.content).toBe('plain text answer');
  });

  it('空转 turn(崩溃/取消,无输出)→ reason 气泡;子 run 轮次不可见', async () => {
    const events = [
      ev('e1', 1, 'user_input', { content: 'q' }),
      ev('e2', 2, 'run_started', {}, { runId: 'run_1' }),
      ev(
        'e3',
        3,
        'assistant_output',
        { content: 'child stuff' },
        { runId: 'run_2', parentRunId: 'run_1' },
      ),
      ev(
        'e4',
        4,
        'run_ended',
        { status: 'failed', reason: 'LLM blew up' },
        { runId: 'run_1' },
      ),
    ];
    const handler = new GetMessagesHandler(makeRepo(events));

    const result = await handler.execute(new GetMessagesQuery('conv_1'));

    expect(result.map(b => [b.role, b.content])).toEqual([
      ['user', 'q'],
      ['assistant', 'LLM blew up'],
    ]);
  });
});
