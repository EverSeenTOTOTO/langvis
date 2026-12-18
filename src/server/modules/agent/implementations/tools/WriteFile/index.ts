import { Inject } from '@nestjs/common';
import { tool } from '@/server/modules/agent/application/tools/register-tool';
import type { Logger } from '@/server/utils/logger';
import { ToolIds } from '@/shared/constants';
import type { ToolConfig } from '@/shared/types';
import type { ToolCallContext } from '@/server/modules/agent/domain/port/tool-call-context.port';
import type { RunEvent } from '@/shared/types/events';
import { Tool } from '@/server/modules/agent/domain/model/tool.base';
import {
  AUTHORIZATION_PORT,
  type AuthorizationPort,
} from '@/server/modules/agent/domain/port/authorization.port';
import { WORKSPACE_PORT } from '@/server/infrastructure/workspace/workspace.port';
import type { WorkspacePort } from '@/server/infrastructure/workspace/workspace.port';
import type { WriteFileInput, WriteFileOutput } from './config';

// 建文件或整体覆盖。授权门与 file_edit 同一把：edit-path 按路径记 grant，同路径第二次写不再问。
@tool(ToolIds.WRITE_FILE)
export default class WriteFileTool extends Tool<WriteFileOutput> {
  readonly id!: string;
  readonly config!: ToolConfig;
  protected readonly logger!: Logger;

  constructor(
    @Inject(WORKSPACE_PORT) private workspaceService: WorkspacePort,
    @Inject(AUTHORIZATION_PORT) private auth: AuthorizationPort,
  ) {
    super();
  }

  digest(_input: Record<string, unknown>, output?: WriteFileOutput) {
    return output
      ? { path: output.path, op: output.created ? 'create' : 'overwrite' }
      : undefined;
  }

  async *call(
    ctx: ToolCallContext,
  ): AsyncGenerator<RunEvent, WriteFileOutput, void> {
    ctx.signal.throwIfAborted();

    const { path, content } = ctx.input as unknown as WriteFileInput;

    const preview = content
      .split('\n')
      .slice(0, 30)
      .map(l => `+ ${l}`)
      .join('\n');
    const more =
      content.split('\n').length > 30
        ? `\n+ … (${content.split('\n').length - 30} more lines)`
        : '';
    const exists = await this.workspaceService.readFile(path, ctx.workDir);

    yield* this.auth.ensureApproved(ctx, 'edit-path', path, {
      prompt: `### ${exists ? '覆盖文件' : '写入文件'}\n**路径:** \`${path}\`\n\n\`\`\`diff\n${preview}${more}\n\`\`\``,
      formSchema: {
        type: 'object' as const,
        properties: {
          confirmed: {
            type: 'boolean' as const,
            title: '确认写入？',
          },
          remark: {
            type: 'string' as const,
            title: '备注',
            description: '可选，拒绝原因',
          },
        },
        required: ['confirmed'],
      },
    });

    ctx.signal.throwIfAborted();
    const result = await this.workspaceService.writeFile(
      path,
      content,
      ctx.workDir,
    );
    return { path, bytes: result.size, created: result.created };
  }
}
