import { describe, it, expect, vi } from 'vitest';
import LoadTool from '@/server/modules/agent/implementations/tools/Load/index';
import type { ToolCallContext } from '@/server/modules/agent/domain/port/tool-call-context.port';

// 资源加载器:只回句柄与长度(正文由视图按句柄现取);句柄不存在时报错,不落加载记录。

const ctxOf = (input: Record<string, unknown>) =>
  ({
    input,
    signal: new AbortController().signal,
  }) as unknown as ToolCallContext;

async function run(loader: LoadTool, input: Record<string, unknown>) {
  const gen = loader.call(ctxOf(input));
  for (;;) {
    const r = await gen.next();
    if (r.done) return r.value;
  }
}

function setup(skills: string[] = ['pdf', 'translate']) {
  const toolService = {
    getAllToolInfo: async () => [
      { id: 'bash', group: 'core', description: 'run a command' },
      { id: 'pdf_extract', group: 'documents', description: 'extract pdf' },
      { id: 'embedding_generate', group: 'internal', description: 'embed' },
    ],
    resolve: vi.fn((id: string) => ({
      id,
      config: { description: `${id} doc` },
    })),
  };
  const skillService = {
    getSkillContent: async (id: string) =>
      skills.includes(id) ? `BODY OF ${id}` : undefined,
    getAllSkillInfo: async () => skills.map(id => ({ id })),
  };
  return {
    tool: new LoadTool(toolService as never, skillService as never),
    toolService,
  };
}

describe('load', () => {
  it('skill=<id> → 句柄 skill:<id> 与正文长度;正文不随返回值走', async () => {
    const { tool } = setup();
    expect(await run(tool, { skill: 'pdf' })).toEqual({
      handle: 'skill:pdf',
      chars: 'BODY OF pdf'.length,
    });
  });

  it('skill 不存在 → 报错并列出可用技能', async () => {
    const { tool } = setup();
    await expect(run(tool, { skill: 'nope' })).rejects.toThrow(
      "Skill 'nope' not found. Available: pdf, translate",
    );
  });

  it('tool=<id> → 句柄 tool:<id>;精确 id 优先、子串回退;internal 组不可加载', async () => {
    const { tool, toolService } = setup();
    const exact = await run(tool, { tool: 'pdf_extract' });
    expect(exact.handle).toBe('tool:pdf_extract');
    expect(exact.chars).toBeGreaterThan(0);
    expect((await run(tool, { tool: 'pdf' })).handle).toBe('tool:pdf_extract');
    await expect(run(tool, { tool: 'embedding' })).rejects.toThrow(
      /not found or not loadable/,
    );
    expect(toolService.resolve).not.toHaveBeenCalledWith('embedding_generate');
  });

  it('两个参数都没给 → 报错', async () => {
    const { tool } = setup();
    await expect(run(tool, {})).rejects.toThrow(/`skill=<id>` or `tool=<id>`/);
  });
});
