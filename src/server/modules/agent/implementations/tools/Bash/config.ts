import { ToolConfig } from '@/shared/types';
import { ToolIds } from '@/shared/constants';

export interface BashInput {
  command: string;
  timeout?: number;
  /** true：不阻塞等待，立即返回 taskId；之后用 tasks 工具拉增量、终止。 */
  background?: boolean;
}

export interface BashOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  /** 后台模式：任务句柄与当前状态。 */
  background?: {
    taskId: string;
    running: boolean;
    exitCode: number | null;
  };
}

// ajv 无法完整推导嵌套 nullable 对象的 JSONSchemaType——outputSchema 形状经运行时校验保障

export const config = {
  name: 'bash',
  kind: 'write',
  group: 'core',
  description: [
    'Run a shell command in the workspace. Read-only commands confined to the workspace run without confirmation; anything else (writes, execution, out-of-workspace paths, shell metacharacters) needs user approval.',
    'The shell is non-interactive: waiting for input (`vim`, `ssh`, prompts) hangs until timeout — pass `-y`/`--yes` where available and avoid TUIs. Use quiet flags and disable pagers (`git --no-pager`, `PAGER=cat`, `curl -s`); noisy output wastes context.',
    '`timeout` kills the process: a timedOut result means "too slow", not "failed" — run long tasks (servers, watchers, builds) with `background: true` and drain or stop them with the `tasks` tool.',
    'Oversized output is saved to a file and replaced by a preview plus its path: search it with `rg -n "<keyword>" -C3 <file>` or read a range with `sed -n` — never cat the whole file. Prefer narrow commands up front (`sed -n` ranges, `rg -m` caps).',
    'Use the dedicated tools for files (`read_file`, `edit_file`, `write_file`) and prefer `rg`/`fd` over `grep`/`find`.',
  ].join('\n'),
  untrustedOutput: true,
  inputSchema: {
    type: 'object',
    properties: {
      command: {
        type: 'string',
        description: 'The shell command to execute.',
      },
      timeout: {
        type: 'number',
        nullable: true,
        description:
          'Suggested timeout in seconds (default 60, max 600). User can adjust during confirmation.',
      },
      background: {
        type: 'boolean',
        nullable: true,
        description:
          'Run without blocking: returns a taskId immediately. Drain its output or terminate it later with the tasks tool. Use for long-running tasks (servers, watchers, builds).',
      },
    },
    required: ['command'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      exitCode: { type: 'number', description: 'Process exit code.' },
      stdout: {
        type: 'string',
        description: 'Standard output.',
      },
      stderr: {
        type: 'string',
        description: 'Standard error output.',
      },
      timedOut: {
        type: 'boolean',
        nullable: true,
        description: 'True if the process was killed due to timeout.',
      },
      background: {
        type: 'object',
        nullable: true,
        description:
          'Present when launched with background:true — taskId plus current running state.',
        properties: {
          taskId: { type: 'string' },
          running: { type: 'boolean' },
          exitCode: { type: 'number', nullable: true },
        },
        required: ['taskId', 'running'],
        additionalProperties: false,
      },
    },
    required: ['exitCode', 'stdout', 'stderr'],
  },
} as unknown as ToolConfig<BashInput, BashOutput>;

export const id = ToolIds.BASH;
