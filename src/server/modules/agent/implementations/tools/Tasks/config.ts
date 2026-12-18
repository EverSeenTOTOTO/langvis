import type { ToolConfig } from '@/shared/types';
import { ToolIds } from '@/shared/constants';

export type TasksAction = 'list' | 'wait' | 'kill';

export interface TasksInput {
  action: TasksAction;
  /** wait / kill 必填。 */
  taskId?: string;
  /** wait：只取最近 N 个字符。 */
  tail?: number;
}

export interface TasksOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
  /** wait / kill：任务句柄与当前状态。 */
  background?: {
    taskId: string;
    running: boolean;
    exitCode: number | null;
  };
}

export const config: ToolConfig<TasksInput, TasksOutput> = {
  name: 'tasks',
  kind: 'write',
  group: 'core',
  description:
    'Manage background tasks started with `bash background:true`. `list` shows the tasks of this conversation; `wait` drains the output a task has produced since you last waited (repeat until running=false); `kill` terminates a task (SIGTERM→SIGKILL).',
  inputSchema: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['list', 'wait', 'kill'],
        description: 'What to do.',
      },
      taskId: {
        type: 'string',
        nullable: true,
        description: 'Task id — required for wait and kill.',
      },
      tail: {
        type: 'number',
        nullable: true,
        description: 'wait only: keep at most the most recent N characters.',
      },
    },
    required: ['action'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      exitCode: { type: 'number', description: 'Always 0.' },
      stdout: {
        type: 'string',
        description: 'Task list, drained output, or a confirmation.',
      },
      stderr: { type: 'string', description: 'Always empty.' },
      background: {
        type: 'object',
        nullable: true,
        description: 'wait / kill: the task id plus its current state.',
        properties: {
          taskId: { type: 'string' },
          running: { type: 'boolean' },
          exitCode: { type: 'number', nullable: true },
        },
        required: ['taskId', 'running'],
      },
    },
    required: ['exitCode', 'stdout', 'stderr'],
  },
  // ajv 无法完整推导嵌套 nullable 对象的 JSONSchemaType——outputSchema 形状经运行时校验保障
} as unknown as ToolConfig<TasksInput, TasksOutput>;

export const id = ToolIds.TASKS;
