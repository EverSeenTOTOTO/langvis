import type { ToolConfig } from '@/shared/types';
import { ToolIds } from '@/shared/constants';

export interface ReadFileInput {
  path: string;
  /** 起始行（从 1 计），缺省从头。 */
  startLine?: number;
  /** 结束行（含），缺省到文件末尾。 */
  endLine?: number;
}

export interface ReadFileOutput {
  path: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  /** 这次没读到的行还有。 */
  truncated: boolean;
  /** 带行号的文本，每行「N: 内容」。 */
  content: string;
}

/** 单次读取的行数上限：再大的文件按范围分多次读。 */
export const MAX_READ_LINES = 2000;

export const config: ToolConfig<ReadFileInput, ReadFileOutput> = {
  name: 'read_file',
  kind: 'read',
  group: 'core',
  description: `Read a text file in the workspace and return it with line numbers (at most ${MAX_READ_LINES} lines per call — pass startLine/endLine to page through larger files, or to re-read a range after a large read was offloaded).`,
  inputSchema: {
    type: 'object',
    properties: {
      path: {
        type: 'string',
        description: 'File path relative to the workspace directory.',
      },
      startLine: {
        type: 'number',
        nullable: true,
        description: 'First line to read, counting from 1. Defaults to 1.',
      },
      endLine: {
        type: 'number',
        nullable: true,
        description: 'Last line to read (inclusive). Defaults to the end.',
      },
    },
    required: ['path'],
  },
  outputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'The file that was read.' },
      startLine: { type: 'number', description: 'First line returned.' },
      endLine: { type: 'number', description: 'Last line returned.' },
      totalLines: {
        type: 'number',
        description: 'Total number of lines in the file.',
      },
      truncated: {
        type: 'boolean',
        description: 'True when lines remain after endLine.',
      },
      content: {
        type: 'string',
        description: 'The requested lines, each prefixed with its number.',
      },
    },
    required: [
      'path',
      'startLine',
      'endLine',
      'totalLines',
      'truncated',
      'content',
    ],
  },
};

export const id = ToolIds.READ_FILE;
