import { describe, it, expect } from 'vitest';
import ReadFileTool from '@/server/modules/agent/implementations/tools/ReadFile/index';
import { MAX_READ_LINES } from '@/server/modules/agent/implementations/tools/ReadFile/config';
import type { ToolCallContext } from '@/server/modules/agent/domain/port/tool-call-context.port';
import type { WorkspacePort } from '@/server/infrastructure/workspace/workspace.port';

// 读文件：带行号返回、按范围分页；路径由 WorkspacePort 限定在工作区内。

const numbered = (from: number, to: number) =>
  Array.from(
    { length: to - from + 1 },
    (_, i) => `${from + i}: line ${from + i}`,
  ).join('\n');
const lines = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join('\n');

function setup(content = lines) {
  const workspace = {
    readFile: async (path: string) =>
      path === 'a.txt' ? { content, size: content.length } : null,
  } as unknown as WorkspacePort;
  return new ReadFileTool(workspace);
}

async function run(tool: ReadFileTool, input: Record<string, unknown>) {
  const gen = tool.call({
    input,
    workDir: '/tmp/w',
    signal: new AbortController().signal,
  } as unknown as ToolCallContext);
  for (;;) {
    const r = await gen.next();
    if (r.done) return r.value;
  }
}

describe('read_file', () => {
  it('整读：每行带行号，报告总行数与是否截断', async () => {
    expect(await run(setup(), { path: 'a.txt' })).toEqual({
      path: 'a.txt',
      startLine: 1,
      endLine: 10,
      totalLines: 10,
      truncated: false,
      content: numbered(1, 10),
    });
  });

  it('按范围读：行号沿用文件里的真实行号；越界的范围被夹到文件头尾', async () => {
    expect(
      await run(setup(), { path: 'a.txt', startLine: 4, endLine: 6 }),
    ).toMatchObject({
      startLine: 4,
      endLine: 6,
      content: numbered(4, 6),
      truncated: true,
    });
    expect(await run(setup(), { path: 'a.txt', startLine: 99 })).toMatchObject({
      startLine: 10,
      endLine: 10,
      truncated: false,
    });
    expect(
      await run(setup(), { path: 'a.txt', startLine: 0, endLine: 999 }),
    ).toMatchObject({ startLine: 1, endLine: 10 });
  });

  it(`单次最多 ${MAX_READ_LINES} 行：超出部分留给下一次`, async () => {
    const big = Array.from(
      { length: MAX_READ_LINES + 5 },
      (_, i) => `l${i}`,
    ).join('\n');
    expect(await run(setup(big), { path: 'a.txt' })).toMatchObject({
      endLine: MAX_READ_LINES,
      totalLines: MAX_READ_LINES + 5,
      truncated: true,
    });
  });

  it('文件不存在 → 报错', async () => {
    await expect(run(setup(), { path: 'nope.txt' })).rejects.toThrow(
      'File not found: nope.txt',
    );
  });
});
