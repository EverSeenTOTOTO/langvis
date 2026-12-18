import { Inject } from '@nestjs/common';
import { tool } from '@/server/modules/agent/application/tools/register-tool';
import type { Logger } from '@/server/utils/logger';
import { ToolIds } from '@/shared/constants';
import type { ToolConfig } from '@/shared/types';
import type { ToolCallContext } from '@/server/modules/agent/domain/port/tool-call-context.port';
import { Tool } from '@/server/modules/agent/domain/model/tool.base';
import { WORKSPACE_PORT } from '@/server/infrastructure/workspace/workspace.port';
import type { WorkspacePort } from '@/server/infrastructure/workspace/workspace.port';
import { MAX_READ_LINES } from './config';
import type { ReadFileInput, ReadFileOutput } from './config';

// 工作区内读文件：带行号返回，按范围分页。路径由 WorkspacePort 限定在工作区内，不需要授权。
@tool(ToolIds.READ_FILE)
export default class ReadFileTool extends Tool<ReadFileOutput> {
  readonly id!: string;
  readonly config!: ToolConfig;
  protected readonly logger!: Logger;

  constructor(@Inject(WORKSPACE_PORT) private workspaceService: WorkspacePort) {
    super();
  }

  async *call(
    ctx: ToolCallContext,
  ): AsyncGenerator<never, ReadFileOutput, void> {
    ctx.signal.throwIfAborted();

    const { path, startLine, endLine } = ctx.input as unknown as ReadFileInput;
    const file = await this.workspaceService.readFile(path, ctx.workDir);
    if (!file) throw new Error(`File not found: ${path}`);

    const lines = file.content.split('\n');
    const totalLines = lines.length;
    const start = Math.min(Math.max(Math.floor(startLine ?? 1), 1), totalLines);
    const end = Math.min(
      Math.floor(endLine ?? totalLines),
      totalLines,
      start + MAX_READ_LINES - 1,
    );

    return {
      path,
      startLine: start,
      endLine: end,
      totalLines,
      truncated: end < totalLines,
      content: lines
        .slice(start - 1, end)
        .map((line, i) => `${start + i}: ${line}`)
        .join('\n'),
    };
  }
}
