import type { ErrRecord, ErrScope } from '@/shared/types/observability';
import { observabilityPolicy } from '@/server/shared/observability-policy';
import { signals } from '@/server/shared/signal';
import Logger from '@/server/utils/logger';
import { TraceContext } from '@/server/utils/trace-context';

const LABEL: Record<ErrScope, string> = {
  run: 'Run',
  tool: 'Tool call',
  parse: 'Parse',
  model: 'Model call',
  job: 'Job',
  http: 'Request',
  record: 'Record write',
  system: 'System',
};

const str = (v: unknown): string | null =>
  typeof v === 'string' && v ? v : typeof v === 'number' ? String(v) : null;

function safeStringify(v: unknown): string {
  try {
    return JSON.stringify(v) ?? String(v);
  } catch {
    return String(v);
  }
}

function clipStack(stack: string | null): string | null {
  if (!stack) return null;
  const lines = stack.split('\n');
  if (lines.length <= observabilityPolicy.errorStackMaxLines) return stack;
  const kept = lines.slice(0, observabilityPolicy.errorStackMaxLines);
  return `${kept.join('\n')}\n    … (+${lines.length - kept.length} more)`;
}

/** 错误归一化：Error、服务商的错误体、裸字符串都收成同一形态——日志里永远有 message 可读。 */
export function normalizeErr(err: unknown): ErrRecord {
  const e = (typeof err === 'object' && err !== null ? err : {}) as {
    name?: unknown;
    message?: unknown;
    stack?: unknown;
    code?: unknown;
    status?: unknown;
    cause?: unknown;
    error?: unknown;
  };
  const cause = e.cause;
  const details = e.error;
  return {
    name: str(e.name) ?? 'Error',
    message:
      str(e.message) ?? (typeof err === 'string' ? err : safeStringify(err)),
    code: str(e.code),
    status: typeof e.status === 'number' ? e.status : null,
    details:
      details && typeof details === 'object' && !Array.isArray(details)
        ? (details as Record<string, unknown>)
        : null,
    stack: clipStack(str(e.stack)),
    cause:
      cause instanceof Error
        ? { name: cause.name, message: cause.message }
        : null,
  };
}

export interface RecordErrOptions {
  /** 预期内的失败（参数不合法、被拒、取消、看门狗收回）记 warn，其余 error。 */
  level?: 'error' | 'warn';
  /** 整行文案（缺省「<层> failed: <message>」）：不是失败的收尾（如看门狗收回）用它写清发生了什么。 */
  message?: string;
}

/** 去掉堆栈：合成的事件原话、我们自己抛的解析错误——栈只会指向记录器 / 解析器，留着只会误导排查。 */
export function stripStack<T>(err: T): T {
  if (err instanceof Error) err.stack = undefined;
  return err;
}

/** 失败节点的统一日志入口（spec §5.5「不漏」）：持有错误对象的现场调它——归一化后的错误与节点键（callId / jobId / stepSeq） */
/** 并列成一行，追踪标识由日志自动带；写成才发 log.failure 让记录器核对、缺了它补。它在失败路径上被调，自己绝不抛——不能盖掉原始错误。 */
export function recordErr(
  scope: ErrScope,
  err: unknown,
  meta: Record<string, unknown> = {},
  { level = 'error', message }: RecordErrOptions = {},
): void {
  const trace = TraceContext.get();
  try {
    const error = normalizeErr(err);
    const rest = { ...meta };
    delete rest.error;
    const line = { source: scope, scope, ...rest, error };
    const text = message ?? `${LABEL[scope]} failed: ${error.message}`;
    if (level === 'warn') Logger.warn(text, line);
    else Logger.error(text, line);
    // 写成了才登记：没写成就不发——记录器据实兜底，不让「有人记过」成为假话。
    signals.emit('log.failure', {
      scope,
      level,
      runId: trace?.runId ?? str(meta.runId),
      callId: str(meta.callId),
    });
  } catch {
    // 记不进日志也不能抛回失败现场——它盖掉的会是真正的错误。
  }
}
