import { describe, it, expect, vi } from 'vitest';
import WriteFileTool from '@/server/modules/agent/implementations/tools/WriteFile/index';
import type { ToolCallContext } from '@/server/modules/agent/domain/port/tool-call-context.port';
import type { AuthorizationPort } from '@/server/modules/agent/domain/port/authorization.port';
import type { WorkspacePort } from '@/server/infrastructure/workspace/workspace.port';

// 建文件或整体覆盖：先过授权门（edit-path，按路径记 grant），再写盘。

function setup(existing: boolean) {
  const auth = {
    ensureApproved: async function* () {
      /* 放行 */
    },
  } as unknown as AuthorizationPort;
  const ensureApproved = vi.spyOn(auth, 'ensureApproved');
  const workspace = {
    readFile: async () => (existing ? { content: 'old', size: 3 } : null),
    writeFile: vi.fn(async () => ({ size: 6, created: !existing })),
  } as unknown as WorkspacePort;
  return {
    tool: new WriteFileTool(workspace, auth),
    ensureApproved,
    workspace,
  };
}

async function run(tool: WriteFileTool, input: Record<string, unknown>) {
  const gen = tool.call({
    input,
    callId: 'tc_1',
    workDir: '/tmp/w',
    signal: new AbortController().signal,
  } as unknown as ToolCallContext);
  for (;;) {
    const r = await gen.next();
    if (r.done) return r.value;
  }
}

describe('write_file', () => {
  it('先过授权门（路径为资源、提示里带 diff 预览），再整体写入', async () => {
    const { tool, ensureApproved, workspace } = setup(false);
    const content = 'const a = 1;\nexport default a;';
    const output = await run(tool, { path: 'src/a.ts', content });

    expect(ensureApproved).toHaveBeenCalledWith(
      expect.anything(),
      'edit-path',
      'src/a.ts',
      expect.objectContaining({
        prompt: expect.stringContaining('+ const a = 1;'),
      }),
    );
    expect(workspace.writeFile).toHaveBeenCalledWith(
      'src/a.ts',
      content,
      '/tmp/w',
    );
    expect(output).toEqual({ path: 'src/a.ts', bytes: 6, created: true });
  });

  it('授权门拒绝 → 不写盘、错误上抛', async () => {
    const auth = {
      ensureApproved: async function* () {
        throw new Error('拒绝授权');
      },
    } as unknown as AuthorizationPort;
    const workspace = {
      readFile: async () => null,
      writeFile: vi.fn(),
    } as unknown as WorkspacePort;
    const tool = new WriteFileTool(workspace, auth);
    await expect(run(tool, { path: 'a.ts', content: 'x' })).rejects.toThrow(
      '拒绝授权',
    );
    expect(workspace.writeFile).not.toHaveBeenCalled();
  });

  it('摘要记下路径与操作（新建/覆盖）', async () => {
    expect(
      setup(false).tool.digest({}, { path: 'a.ts', bytes: 1, created: true }),
    ).toEqual({ path: 'a.ts', op: 'create' });
    expect(
      setup(true).tool.digest({}, { path: 'a.ts', bytes: 1, created: false }),
    ).toEqual({ path: 'a.ts', op: 'overwrite' });
  });
});
