import { describe, it, expect, vi } from 'vitest';
import { RunMessageProjector } from '@/server/modules/conversation/application/service/run-message-projector';
import type { SessionManager } from '@/server/modules/conversation/application/service/session-manager';
import type { ConversationEventRepositoryPort } from '@/server/modules/conversation/domain/port/conversation-event.repository.port';

function setup() {
  const appended: unknown[] = [];
  const eventRepo = {
    append: vi.fn(
      async (_cid: string, rows: Array<Record<string, unknown>>) => {
        appended.push(...rows);
        return rows.map((r, i) => ({
          ...r,
          id: `evt_${appended.length + i}`,
          seq: appended.length + i,
          at: new Date(0),
        }));
      },
    ),
  } as unknown as ConversationEventRepositoryPort & {
    append: ReturnType<typeof vi.fn>;
  };
  const mirrored: unknown[] = [];
  const sessionManager = {
    appendContextEvent: vi.fn((_cid: string, e: unknown) => mirrored.push(e)),
  } as unknown as SessionManager;
  const projector = new RunMessageProjector(eventRepo, sessionManager);
  return { projector, eventRepo, appended, mirrored };
}

describe('RunMessageProjector — 轮次工件双写 + 事件日志 + ctx 镜像', () => {
  it('round→assistant_output、observation→tool_result(逐字),同链同序,镜像进 ctx', async () => {
    const { projector, appended, mirrored } = setup();

    projector.enqueueAppend('conv_1', 'run_1', {
      type: 'round',
      content: 'ENVELOPE',
    });
    projector.enqueueAppend('conv_1', 'run_1', {
      type: 'observation',
      content: 'Observation: ok\n',
    });
    await projector.drain('conv_1');

    expect(appended).toEqual([
      {
        type: 'assistant_output',
        runId: 'run_1',
        payload: { content: 'ENVELOPE' },
      },
      {
        type: 'tool_result',
        runId: 'run_1',
        payload: { observation: 'Observation: ok\n' },
      },
    ]);
    expect(mirrored).toHaveLength(2);
  });

  it('appendLifecycle:run_started/run_ended 走同一链(仅事件,无消息行)+ ctx 镜像', async () => {
    const { projector, appended, mirrored } = setup();

    projector.appendLifecycle('conv_1', {
      type: 'run_started',
      runId: 'run_9',
      payload: {},
    });
    await projector.drain('conv_1');

    expect(appended).toEqual([
      { type: 'run_started', runId: 'run_9', payload: {} },
    ]);
    expect(mirrored).toHaveLength(1);
  });

  it('事件追加失败仅告警不毒化队列:后续轮次照常', async () => {
    const { projector, eventRepo, appended } = setup();
    (eventRepo.append as any)
      .mockRejectedValueOnce(new Error('db down'))
      .mockImplementationOnce(async (_c: string, rows: unknown[]) => {
        appended.push(...rows);
        return rows.map(() => ({}));
      });

    projector.appendLifecycle('conv_1', {
      type: 'run_started',
      runId: 'run_1',
      payload: {},
    });
    projector.appendLifecycle('conv_1', {
      type: 'run_ended',
      runId: 'run_1',
      payload: { status: 'completed' },
    });
    await projector.drain('conv_1');

    expect(appended).toEqual([
      { type: 'run_ended', runId: 'run_1', payload: { status: 'completed' } },
    ]);
  });

  it('drain 无在飞队列立即返回', async () => {
    const { projector } = setup();
    await expect(projector.drain('conv_1')).resolves.toBeUndefined();
  });
});
