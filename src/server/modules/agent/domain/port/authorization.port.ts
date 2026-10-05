import type { RunEvent } from '@/shared/types/events';

// 横切授权：Action×Resource。越界工具共用此门；grant 持久于 workDir 文件，跨 run（含子 agent）复用。
export type AuthAction = 'read-path' | 'exec-cmd' | 'edit-path';

export interface EnsureApprovedOptions {
  /** HITL 展示给用户的说明文案（markdown）。 */
  prompt: string;
  /** AskUser 表单 schema（含 confirmed 等字段）。 */
  formSchema: object;
}

/** 授权门上下文窄视图(ToolCallContext 结构化兼容)——断与工具上下文的类型环。 */
export interface AuthorizationContext {
  readonly callId: string;
  readonly signal: AbortSignal;
  readonly workDir: string;
  readonly conversationId: string;
  readonly interactive: boolean;
  readonly runtimeConfig: unknown;
}

export interface AuthorizationPort {
  // ensureApproved：命中已授 → return；interactive 弹 AskUser（allow 写文件返 data，deny 抛）；非 interactive → 抛。
  ensureApproved(
    ctx: AuthorizationContext,
    action: AuthAction,
    resource: string,
    opts: EnsureApprovedOptions,
  ): AsyncGenerator<RunEvent, Record<string, unknown> | void, void>;
}

export const AUTHORIZATION_PORT = Symbol('AUTHORIZATION_PORT');
