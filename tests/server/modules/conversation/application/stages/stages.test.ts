import { describe, it, expect, vi, beforeEach } from 'vitest';
import { UsageStage } from '@/server/modules/conversation/application/stages/usage-stage';
import { ConvFoldStage } from '@/server/modules/conversation/application/stages/conv-fold-stage';
import { StagePlan } from '@/server/shared/context';
import type { ConversationEvent } from '@/shared/types/conversation-event';
import type { ConversationEventRepositoryPort } from '@/server/modules/conversation/domain/port/conversation-event.repository.port';
import type { StreamFrame } from '@/shared/types/events';

const { foldMock } = vi.hoisted(() => ({ foldMock: vi.fn() }));
vi.mock('@/server/shared/compaction/summarizer', () => ({ fold: foldMock }));

const COMPACTION = { threshold: 0.8, windowSize: 10 };

function ev(
  id: string,
  seq: number,
  type: string,
  payload: unknown,
  extra: Record<string, unknown> = {},
): ConversationEvent {
  return {
    id,
    conversationId: 'conv_test',
    seq,
    type: type as ConversationEvent['type'],
    runId: null,
    parentRunId: null,
    payload: payload as ConversationEvent['payload'],
    at: new Date(0),
    ...extra,
  };
}

function makeCtx(events: ConversationEvent[]) {
  return {
    kind: 'conv' as const,
    conversationId: 'conv_test',
    events,
    runtimeConfig: { context: { convFold: COMPACTION } },
  };
}

function mockProvider(contextSize: number) {
  return { resolveContextSize: () => contextSize } as never;
}

async function collect(gen: AsyncGenerator<any, any, any>) {
  const out: any[] = [];
  for await (const e of gen) out.push(e);
  return out;
}

describe('conv stage 清单（CONTEXT_STAGES 显式发现）', () => {
  const buildStages = () => [
    new ConvFoldStage(
      { append: vi.fn() } as unknown as ConversationEventRepositoryPort,
      mockProvider(8000),
      { chatContent: vi.fn(async () => 'S') } as never,
    ),
    new UsageStage(mockProvider(8000)),
  ];

  it('清单覆盖全部 stage（reconstruct 已随事件模型删除）', () => {
    const registered = buildStages().map(s => s.constructor);
    expect(registered).toHaveLength(2);
    expect(registered).toContain(UsageStage);
    expect(registered).toContain(ConvFoldStage);
  });

  it('相位分桶：conv-fold+usage 进 turn-end，usage 进 activated', () => {
    const plan = new StagePlan(buildStages() as never);
    const ids = (ts: readonly { id: string }[]) => ts.map(t => t.id);
    expect(ids(plan.forPhase('activated'))).toEqual(['usage']);
    expect(ids(plan.forPhase('turn-start'))).toEqual([]);
    expect(ids(plan.forPhase('turn-end'))).toEqual(['conv-fold', 'usage']);
  });
});

describe('UsageStage', () => {
  it('从事件镜像 + 派生 contextSize 算用量并 yield conversation_usage', async () => {
    const events = [
      ev('e1', 1, 'context', { content: 'ctx' }),
      ev('e2', 2, 'user_input', { content: 'hello world question' }),
    ];
    const frames = await collect(
      new UsageStage(mockProvider(8000)).apply(makeCtx(events)),
    );
    expect(frames).toHaveLength(1);
    const usage = frames[0] as Extract<
      StreamFrame,
      { type: 'conversation_usage' }
    >;
    expect(usage.type).toBe('conversation_usage');
    expect(usage.total).toBe(8000);
    expect(usage.used).toBeTypeOf('number');
  });
});

describe('ConvFoldStage', () => {
  beforeEach(() => foldMock.mockReset());

  function makeEventRepo() {
    return {
      append: vi.fn(
        async (_cid: string, rows: Array<Record<string, unknown>>) =>
          rows.map((r, i) => ({ ...r, id: `evt_new_${i}`, seq: 999 })),
      ),
    } as unknown as ConversationEventRepositoryPort & {
      append: ReturnType<typeof vi.fn>;
    };
  }

  it('未超阈时不动（不 fold、不落事件）', async () => {
    foldMock.mockResolvedValue('RECAP');
    const eventRepo = makeEventRepo();
    const events = [
      ev('e1', 1, 'user_input', { content: 'q' }),
      ev('e2', 2, 'run_started', {}, { runId: 'r1' }),
      ev('e3', 3, 'assistant_output', { content: 'a' }, { runId: 'r1' }),
      ev('e4', 4, 'run_ended', { status: 'completed' }, { runId: 'r1' }),
    ];
    const before = events.length;
    await collect(
      new ConvFoldStage(eventRepo, mockProvider(1_000_000), {
        chatContent: vi.fn(async () => 'S'),
      } as never).apply(makeCtx(events)),
    );
    expect(foldMock).not.toHaveBeenCalled();
    expect(eventRepo.append).not.toHaveBeenCalled();
    expect(events.length).toBe(before);
  });

  it('超阈时 fold → 落 compact 事件 → append 到 ctx 事件镜像', async () => {
    foldMock.mockResolvedValue('THE RECAP');
    const eventRepo = makeEventRepo();
    const events = [
      ev('e1', 1, 'user_input', { content: 'question one' }),
      ev('e2', 2, 'run_started', {}, { runId: 'r1' }),
      ev(
        'e3',
        3,
        'assistant_output',
        { content: 'answer one' },
        { runId: 'r1' },
      ),
      ev('e4', 4, 'run_ended', { status: 'completed' }, { runId: 'r1' }),
    ];

    const frames = await collect(
      new ConvFoldStage(eventRepo, mockProvider(10), {
        chatContent: vi.fn(async () => 'S'),
      } as never).apply(makeCtx(events)),
    );

    expect(frames).toHaveLength(0); // fold 不发帧
    expect(foldMock).toHaveBeenCalledTimes(1);
    expect(eventRepo.append).toHaveBeenCalledWith('conv_test', [
      { type: 'compact', payload: { content: 'THE RECAP' } },
    ]);
    expect(events.length).toBe(5);
    const compact = events[4]!;
    expect(compact.type).toBe('compact');
    expect(compact.id).toBe('evt_new_0');
  });

  it('fold 返回空时不落事件', async () => {
    foldMock.mockResolvedValue('');
    const eventRepo = makeEventRepo();
    const events = [
      ev('e1', 1, 'user_input', { content: 'q one' }),
      ev('e2', 2, 'run_started', {}, { runId: 'r1' }),
      ev('e3', 3, 'assistant_output', { content: 'a one' }, { runId: 'r1' }),
      ev('e4', 4, 'run_ended', { status: 'completed' }, { runId: 'r1' }),
    ];
    await collect(
      new ConvFoldStage(eventRepo, mockProvider(10), {
        chatContent: vi.fn(async () => 'S'),
      } as never).apply(makeCtx(events)),
    );
    expect(eventRepo.append).not.toHaveBeenCalled();
    expect(events.length).toBe(4);
  });
});
