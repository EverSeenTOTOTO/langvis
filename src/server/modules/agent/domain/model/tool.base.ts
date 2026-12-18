import type { Logger } from '@/server/utils/logger';
import type { ToolConfig, ToolDigest } from '@/shared/types';
import type { ToolCallContext } from '../port/tool-call-context.port';
import type { RunEvent } from '@/shared/types/events';

export abstract class Tool<O = unknown> {
  abstract readonly id: string;
  abstract readonly config: ToolConfig;

  protected abstract readonly logger: Logger;

  abstract call(ctx: ToolCallContext): AsyncGenerator<RunEvent, O, void>;

  /** 结构化摘要（执行账本的原料）：`cmd` + `exitCode` 记为一次命令，`path` + `op` 记为一次文件操作。output 只在成功时提供。 */
  digest?(
    input: Record<string, unknown>,
    output?: O,
    error?: string,
  ): ToolDigest | undefined;
}

export type ToolConstructor = new (...args: any[]) => Tool;
