import { describe, it, expect } from 'vitest';
import TasksTool from '@/server/modules/agent/implementations/tools/Tasks/index';
import { BackgroundTaskRegistry } from '@/server/modules/agent/application/service/background-task-registry';
import type { ToolCallContext } from '@/server/modules/agent/domain/port/tool-call-context.port';

// 后台任务控制面：list / wait / kill。任务按会话归属，别的会话的 taskId 等于不存在。

const ctxOf = (input: Record<string, unknown>, conversationId = 'conv_1') =>
  ({
    input,
    conversationId,
    signal: new AbortController().signal,
  }) as unknown as ToolCallContext;

async function run(
  tool: TasksTool,
  input: Record<string, unknown>,
  cid?: string,
) {
  const gen = tool.call(ctxOf(input, cid));
  for (;;) {
    const r = await gen.next();
    if (r.done) return r.value;
  }
}

function fakeChild() {
  return { stdout: null, stderr: null, on: () => undefined } as never;
}

function setup() {
  const registry = new BackgroundTaskRegistry();
  const tool = new TasksTool(registry);
  const a = registry.register({
    conversationId: 'conv_1',
    command: 'sleep 1',
    child: fakeChild(),
  });
  registry.register({
    conversationId: 'conv_1',
    command: 'sleep 2',
    child: fakeChild(),
  });
  registry.register({
    conversationId: 'conv_other',
    command: 'sleep 3',
    child: fakeChild(),
  });
  return { tool, a };
}

describe('tasks', () => {
  it('list：只列本会话的任务（按启动先后，带状态与命令）；没有任务时给一句说明', async () => {
    const { tool, a } = setup();
    const listed = (await run(tool, { action: 'list' })).stdout.split('\n');
    expect(listed).toHaveLength(2);
    expect(listed[0]).toBe(`${a.taskId}\trunning\tsleep 1`);
    expect(listed[1]).toMatch(/^\S+\trunning\tsleep 2$/);
    expect(await run(tool, { action: 'list' }, 'conv_empty')).toMatchObject({
      stdout: 'no background tasks',
    });
  });

  it('wait：取自上次以来的增量并报告任务状态；再次 wait 不重复已取过的输出', async () => {
    const { tool, a } = setup();
    a.output = 'hello world';
    expect(await run(tool, { action: 'wait', taskId: a.taskId })).toEqual({
      exitCode: 0,
      stdout: 'hello world',
      stderr: '',
      background: { taskId: a.taskId, running: true, exitCode: null },
    });
    a.output += '!';
    a.exitCode = 0;
    expect(
      await run(tool, { action: 'wait', taskId: a.taskId, tail: 1 }),
    ).toMatchObject({
      stdout: '!',
      background: { running: false, exitCode: 0 },
    });
  });

  it('kill：终止任务；任务不存在或不属于本会话 → 报错', async () => {
    const { tool, a } = setup();
    expect(await run(tool, { action: 'kill', taskId: a.taskId })).toMatchObject(
      {
        stdout: `killed ${a.taskId}`,
        background: { running: false },
      },
    );
    expect(a.killed).toBe(true);
    await expect(
      run(tool, { action: 'kill', taskId: a.taskId }, 'conv_other'),
    ).rejects.toThrow(/not found/);
    await expect(run(tool, { action: 'wait' })).rejects.toThrow(
      /needs a taskId/,
    );
  });
});
