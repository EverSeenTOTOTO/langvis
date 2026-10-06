import { describe, it, expect, vi } from 'vitest';
import { RunMessageProjector } from '@/server/modules/conversation/application/service/run-message-projector';
import type { SessionManager } from '@/server/modules/conversation/application/service/session-manager';
import type { MessageRepositoryPort } from '@/server/modules/conversation/domain/port/message.repository.port';
import type { Message } from '@/shared/types/entities';

function row(p: Partial<Message> & { id: string }): Message {
  return {
    role: 'assistant',
    content: '',
    createdAt: new Date(),
    conversationId: 'conv_1',
    ...p,
  } as Message;
}

function setup() {
  const created: Array<Record<string, unknown>> = [];
  const messageRepo = {
    batchCreate: vi.fn(
      async (_cid: string, rows: Array<Record<string, unknown>>) => {
        const saved = rows.map((r, i) =>
          row({ id: `m${created.length + i}`, ...r }),
        );
        created.push(...rows);
        return saved;
      },
    ),
  } as unknown as MessageRepositoryPort & {
    batchCreate: ReturnType<typeof vi.fn>;
  };
  const upserts: Message[] = [];
  const sessionManager = {
    upsertContextRow: vi.fn((_cid: string, r: Message) => upserts.push(r)),
  } as unknown as SessionManager;
  const projector = new RunMessageProjector(messageRepo, sessionManager);
  return { projector, messageRepo, created, upserts };
}

describe('RunMessageProjector — 轮次工件落库 + ctx 镜像', () => {
  it('placeholder 先镜像，round/observation 按入队序落库并镜像（kind/role/agentRunId 正确）', async () => {
    const { projector, created, upserts } = setup();

    projector.enqueuePlaceholder('conv_1', async () =>
      row({ id: 'msg_ph', agentRunId: 'run_1' }),
    );
    projector.enqueueAppend('conv_1', 'run_1', {
      type: 'round',
      content: '<tool_call>…',
    });
    projector.enqueueAppend('conv_1', 'run_1', {
      type: 'observation',
      content: 'Observation: ok\n',
    });
    await projector.drain('conv_1');

    expect(upserts.map(r => r.id)).toEqual(['msg_ph', 'm0', 'm1']);
    expect(created[0]).toMatchObject({
      role: 'assistant',
      content: '<tool_call>…',
      meta: { kind: 'run_action' },
      agentRunId: 'run_1',
    });
    expect(created[1]).toMatchObject({
      role: 'user',
      content: 'Observation: ok\n',
      meta: { kind: 'run_observation' },
      agentRunId: 'run_1',
    });
  });

  it('append 失败仅告警不毒化队列：后续轮次行照常落库', async () => {
    const { projector, messageRepo, upserts } = setup();
    messageRepo.batchCreate
      .mockRejectedValueOnce(new Error('db down'))
      .mockImplementationOnce(async () => [row({ id: 'm_ok' })]);

    projector.enqueueAppend('conv_1', 'run_1', {
      type: 'round',
      content: 'lost',
    });
    projector.enqueueAppend('conv_1', 'run_1', {
      type: 'observation',
      content: 'kept',
    });
    await projector.drain('conv_1');

    expect(upserts.map(r => r.id)).toEqual(['m_ok']);
  });

  it('drain 无在飞队列立即返回；placeholder load 失败不镜像', async () => {
    const { projector, upserts } = setup();

    await expect(projector.drain('conv_1')).resolves.toBeUndefined();
    projector.enqueuePlaceholder('conv_1', async () => null);
    await projector.drain('conv_1');
    expect(upserts).toEqual([]);
  });
});
