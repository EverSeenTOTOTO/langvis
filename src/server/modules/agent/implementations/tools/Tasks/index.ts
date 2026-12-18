import { Inject } from '@nestjs/common';
import { tool } from '@/server/modules/agent/application/tools/register-tool';
import type { Logger } from '@/server/utils/logger';
import { ToolIds } from '@/shared/constants';
import type { ToolConfig } from '@/shared/types';
import type { ToolCallContext } from '@/server/modules/agent/domain/port/tool-call-context.port';
import { Tool } from '@/server/modules/agent/domain/model/tool.base';
import { BackgroundTaskRegistry } from '@/server/modules/agent/application/service/background-task-registry';
import type { TasksInput, TasksOutput } from './config';

// 后台任务控制面：list / wait / kill。任务按会话归属——别的会话的 taskId 等于不存在。
@tool(ToolIds.TASKS)
export default class TasksTool extends Tool<TasksOutput> {
  readonly id!: string;
  readonly config!: ToolConfig;
  protected readonly logger!: Logger;

  constructor(
    @Inject(BackgroundTaskRegistry)
    private readonly backgroundTasks: BackgroundTaskRegistry,
  ) {
    super();
  }

  async *call(ctx: ToolCallContext): AsyncGenerator<never, TasksOutput, void> {
    ctx.signal.throwIfAborted();

    const { action, taskId, tail } = ctx.input as unknown as TasksInput;

    if (action === 'list') {
      const tasks = this.backgroundTasks.listByConversation(ctx.conversationId);
      const stdout = tasks.length
        ? tasks
            .map(
              t =>
                `${t.taskId}\t${t.exitCode === null ? 'running' : `exit ${t.exitCode}`}\t${t.command}`,
            )
            .join('\n')
        : 'no background tasks';
      return { exitCode: 0, stdout, stderr: '' };
    }

    if (!taskId) throw new Error(`\`${action}\` needs a taskId`);
    const task = this.backgroundTasks.get(taskId);
    if (!task || task.conversationId !== ctx.conversationId) {
      throw new Error(`background task not found: ${taskId}`);
    }

    if (action === 'kill') {
      this.backgroundTasks.kill(task);
      return {
        exitCode: 0,
        stdout: `killed ${task.taskId}`,
        stderr: '',
        background: { taskId: task.taskId, running: false, exitCode: null },
      };
    }

    const output = this.backgroundTasks.drain(task, tail);
    return {
      exitCode: 0,
      stdout: output,
      stderr: '',
      background: {
        taskId: task.taskId,
        running: task.exitCode === null,
        exitCode: task.exitCode,
      },
    };
  }
}
