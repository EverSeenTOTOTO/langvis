import { Inject } from '@nestjs/common';
import { tool } from '@/server/modules/agent/application/tools/register-tool';
import type { Logger } from '@/server/utils/logger';
import { ToolIds } from '@/shared/constants';
import type { ToolConfig } from '@/shared/types';
import { Tool } from '@/server/modules/agent/domain/model/tool.base';
import type { ToolCallContext } from '@/server/modules/agent/domain/port/tool-call-context.port';
import { ToolService } from '@/server/modules/agent/application/service/tool.service';
import { SkillService } from '@/server/modules/agent/application/service/skill.service';
import { formatToolsToMarkdown } from '@/server/modules/agent/application/service/format-tools';
import type { LoadInput, LoadOutput } from './config';

// 资源加载器:取回一份资源(技能正文 / 工具完整参数)并交给主循环落一条加载记录。
// 正文不随日志走——视图按句柄现取,所以这里只回句柄与长度。
@tool(ToolIds.LOAD)
export default class LoadTool extends Tool<LoadOutput> {
  readonly id!: string;
  readonly config!: ToolConfig;
  protected readonly logger!: Logger;

  constructor(
    @Inject(ToolService) private readonly toolService: ToolService,
    @Inject(SkillService) private readonly skillService: SkillService,
  ) {
    super();
  }

  async *call(ctx: ToolCallContext): AsyncGenerator<never, LoadOutput, void> {
    ctx.signal.throwIfAborted();

    const { skill, tool: toolArg } = ctx.input as LoadInput;

    if (skill) {
      const content = await this.skillService.getSkillContent(skill);
      if (content === undefined) {
        const available = (await this.skillService.getAllSkillInfo())
          .map(s => s.id)
          .join(', ');
        throw new Error(`Skill '${skill}' not found. Available: ${available}`);
      }
      return { handle: `skill:${skill}`, chars: content.length };
    }

    if (toolArg) {
      const resolved = await this.resolveTool(toolArg);
      if (!resolved) {
        throw new Error(`Tool '${toolArg}' not found or not loadable.`);
      }
      const content = formatToolsToMarkdown([resolved], { detail: true });
      return { handle: `tool:${resolved.id}`, chars: content.length };
    }

    throw new Error('Provide `skill=<id>` or `tool=<id>`.');
  }

  /** 精确 id 优先,回退到 id 子串包含;internal 组不对模型开放。 */
  private async resolveTool(id: string): Promise<Tool | undefined> {
    const term = id.toLowerCase();
    const all = (await this.toolService.getAllToolInfo()).filter(
      t => t.group !== 'internal',
    );
    const hit =
      all.find(t => t.id.toLowerCase() === term) ??
      all.find(t => t.id.toLowerCase().includes(term));
    return hit ? this.toolService.resolve(hit.id) : undefined;
  }
}
