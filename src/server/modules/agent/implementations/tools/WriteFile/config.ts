import type { ToolConfig } from '@/shared/types';
import { ToolIds } from '@/shared/constants';

export interface WriteFileInput {
  path: string;
  content: string;
}

export interface WriteFileOutput {
  path: string;
  /** 写入的字节数。 */
  bytes: number;
  /** true：文件原先不存在。 */
  created: boolean;
}

export const config: ToolConfig<WriteFileInput, WriteFileOutput> = {
  name: 'write_file',
  kind: 'write',
  group: 'core',
  description:
    'Create a file or overwrite an existing one with the full content. Paths are relative to the workspace directory; parent directories are created as needed. Requires user confirmation the first time a path is written.',
  inputSchema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'File path relative to the workspace directory.',
      },
      content: {
        type: 'string',
        description:
          'The complete content of the file. Text is taken literally — no escaping needed.',
      },
    },
    required: ['path', 'content'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'The file that was written.' },
      bytes: { type: 'number', description: 'Number of bytes written.' },
      created: {
        type: 'boolean',
        description: 'True when the file did not exist before.',
      },
    },
    required: ['path', 'bytes', 'created'],
  },
};

export const id = ToolIds.WRITE_FILE;
