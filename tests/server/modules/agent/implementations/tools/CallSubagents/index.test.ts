import { describe, it, expect, vi } from 'vitest';
import type { EnrichedEvent, RunEvent } from '@/shared/types/events';
import type { LaunchParams } from '@/server/modules/agent/domain/port/agent-run-context.port';
import { ToolSet } from '@/server/modules/agent/domain/model/tool-set.vo';
import { ToolIds } from '@/shared/constants';
import CallSubagentsTool from '@/server/modules/agent/implementations/tools/CallSubagents/index';
import { SUBAGENT_PROMPT } from '@/server/modules/agent/application/service/base-prompt';

function makeCtx(input: unknown, signal?: AbortSignal) {
  return {
    callId: 'tc_parent',
    input,
    signal: signal ?? new AbortController().signal,
    workDir: '/tmp/wd',
    llm: {},
    runId: 'run_parent',
    run: { runId: 'run_parent' },
    runtimeConfig: { model: { modelId: 'p:m' } },
  } as never;
}

async function drain<T, R>(
  gen: AsyncGenerator<T, R>,
): Promise<{ yielded: T[]; value: R }> {
  const yielded: T[] = [];
  let value!: R;
  while (true) {
    const r = await gen.next();
    if (r.done) {
      value = r.value;
      break;
    }
    yielded.push(r.value);
  }
  return { yielded, value };
}

describe('CallSubagentsTool', () => {
  it('launches children concurrently, re-yields their events as tool_progress, aggregates allSettled', async () => {
    let callIdx = 0;
    const launch = vi.fn((params: LaunchParams) => {
      const idx = callIdx++;
      return (async function* (): AsyncGenerator<EnrichedEvent> {
        yield { type: 'start', runId: params.runId, at: 0 };
        if (idx === 0) {
          yield {
            type: 'tool_call',
            callId: 'c',
            toolName: ToolIds.RESPONSE_USER,
            toolArgs: { message: 'A done' },
            runId: params.runId,
            at: 0,
          } as EnrichedEvent;
          yield { type: 'final', runId: params.runId, at: 0 };
        } else {
          yield {
            type: 'error',
            error: 'boom',
            runId: params.runId,
            at: 0,
          };
        }
      })();
    });
    const buildToolSet = vi.fn(() =>
      ToolSet.of([
        { id: 'response_user', mode: 'inline', kind: 'write' },
        { id: 'call_subagents', mode: 'inline', kind: 'write' },
        { id: 'ask_user', mode: 'inline', kind: 'write' },
      ]),
    );
    const prefix = vi.fn(async () => [
      { role: 'system', content: 'RULES' },
      { role: 'system', content: 'FIXED' },
    ]);
    const agentService = { buildToolSet, prefix } as never;
    const executor = { launch } as never;

    const tool = new CallSubagentsTool(executor, agentService);
    const { yielded, value } = await drain(
      tool.call(
        makeCtx({
          children: [
            { brief: 'b1', query: 'q1' },
            { brief: 'b2', query: 'q2' },
          ],
        }),
      ),
    );

    // child ToolSet = 父预设减 call_subagents（ask_user 留着，提问经父 run 上报）;规则段取 SUBAGENT_PROMPT
    expect(buildToolSet).toHaveBeenCalledWith({ model: { modelId: 'p:m' } }, [
      ToolIds.CALL_SUBAGENTS,
    ]);
    expect(prefix).toHaveBeenCalledWith(
      { model: { modelId: 'p:m' } },
      {
        exclude: [ToolIds.CALL_SUBAGENTS],
        base: SUBAGENT_PROMPT,
      },
    );
    expect(launch).toHaveBeenCalledTimes(2);

    // first two yields are per-child started blobs ({ childRunId, brief, query }),
    // rest are the children's events re-yielded as tool_progress
    expect(yielded).toHaveLength(7); // 2 started + child0(3) + child1(2)
    const startedBlobs = yielded.slice(0, 2) as Array<{
      data: { childRunId: string; brief: string; query: string };
    }>;
    expect(startedBlobs[0].data).toMatchObject({ brief: 'b1', query: 'q1' });
    expect(startedBlobs[1].data).toMatchObject({ brief: 'b2', query: 'q2' });

    const eventBlobs = yielded.slice(2);
    expect(
      eventBlobs.every(e => (e as { type: string }).type === 'tool_progress'),
    ).toBe(true);
    expect(
      eventBlobs.every(e => (e as { callId: string }).callId === 'tc_parent'),
    ).toBe(true);
    expect(
      new Set(
        eventBlobs.map(
          e => (e as { data: { childRunId: string } }).data.childRunId,
        ),
      ).size,
    ).toBe(2);
    // started blobs' runIds are exactly the children that emitted events
    expect(
      startedBlobs.every(s =>
        eventBlobs.some(
          e =>
            (e as { data: { childRunId: string } }).data.childRunId ===
            s.data.childRunId,
        ),
      ),
    ).toBe(true);

    // aggregated results: one completed (with response), one failed
    expect(value.results).toHaveLength(2);
    const completed = value.results.find(
      (r: { status: string }) => r.status === 'completed',
    );
    expect(completed?.response).toBe('A done');
    expect(
      value.results.some((r: { status: string }) => r.status === 'failed'),
    ).toBe(true);
  });

  it('passes parentSignal / workDir / runtimeConfig / seed to each child launch', async () => {
    const launch = vi.fn((params: LaunchParams) =>
      (async function* (): AsyncGenerator<EnrichedEvent> {
        yield { type: 'final', runId: params.runId, at: 0 };
      })(),
    );
    const agentService = {
      buildToolSet: () => ToolSet.of([]),
      prefix: async () => [
        { role: 'system', content: 'RULES' },
        { role: 'system', content: 'FIXED' },
      ],
    } as never;
    const executor = { launch } as never;
    const tool = new CallSubagentsTool(executor, agentService);

    const controller = new AbortController();
    await tool
      .call(
        makeCtx({ children: [{ brief: 'b', query: 'q' }] }, controller.signal),
      )
      .next();

    const params = launch.mock.calls[0][0] as LaunchParams;
    expect(params.parentSignal).toBe(controller.signal);
    expect(params.workDir).toBe('/tmp/wd');
    expect(params.runtimeConfig).toEqual({ model: { modelId: 'p:m' } });
    // 子 run 的前缀 = [规则段, 固定段, 任务背景] + 提问;它没有会话历史,日志镜像从空开始
    expect(params.prefix).toEqual([
      { role: 'system', content: 'RULES' },
      { role: 'system', content: 'FIXED' },
      { role: 'system', content: '## 任务背景\nb' },
      { role: 'user', content: 'q' },
    ]);
    expect(params.events).toEqual([]);
  });

  it('子的提问越级上报：顶层转出一条待答请求（requestId = 父调用#子run，带来源），答案回到子 run', async () => {
    const childRun = { runId: 'run_child' };
    const launch = vi.fn((params: LaunchParams) =>
      (async function* (): AsyncGenerator<EnrichedEvent> {
        yield {
          type: 'tool_progress',
          callId: 'tc_child',
          data: {
            status: 'awaiting_input',
            message: '需要确认',
            schema: { type: 'object' },
          },
          runId: params.runId,
          at: 0,
        } as EnrichedEvent;
        yield { type: 'final', runId: params.runId, at: 0 };
      })(),
    );
    const executor = {
      launch,
      getActiveRun: vi.fn(() => childRun),
      registerEscalation: vi.fn(),
      releaseEscalation: vi.fn(),
    };
    const tool = new CallSubagentsTool(
      executor as never,
      {
        buildToolSet: () => ToolSet.of([]),
        prefix: async () => [
          { role: 'system', content: 'RULES' },
          { role: 'system', content: 'FIXED' },
        ],
      } as never,
    );

    const { yielded, value } = await drain(
      tool.call(
        makeCtx({
          children: [{ brief: '重构登录页', query: 'q1' }],
        }),
      ),
    );
    const progress = yielded.filter(
      (e): e is Extract<RunEvent, { type: 'tool_progress' }> =>
        e.type === 'tool_progress',
    );

    const requestId = `tc_parent#${launch.mock.calls[0]![0].runId}`;
    expect(executor.registerEscalation).toHaveBeenCalledWith(
      requestId,
      childRun,
    );
    expect(executor.releaseEscalation).toHaveBeenCalledWith(requestId);

    const escalated = progress.find(e => e.callId === requestId)!;
    expect(escalated.data).toMatchObject({
      status: 'awaiting_input',
      message: '需要确认\n\n（来自子任务「重构登录页」）',
      schema: { type: 'object' },
      source: { childRunId: expect.any(String), brief: '重构登录页' },
    });
    // 这一条不再嵌套转发（顶层已经出过），其余子事件照常嵌套
    const nested = progress.filter(
      e => e.callId === 'tc_parent' && 'event' in (e.data as object),
    );
    expect(
      nested.map(e => (e.data as { event: EnrichedEvent }).event.type),
    ).toEqual(['final']);
    expect(value.results[0]!.status).toBe('completed');
  });
});
