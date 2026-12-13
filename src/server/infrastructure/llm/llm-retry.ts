import {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
} from 'openai';
import { abortableDelay } from '@/server/utils/abort';
import type { LlmStreamChunk } from '@/server/shared/llm.port';

// LLM 调用的透明重试——全链路唯一的一层自动重试（SDK 内部重试在 provider 里关闭，免得两层策略相乘）。
// 策略与理由见 docs/job-spine.md「上游透明重试」。

export const LLM_MAX_TRANSPARENT_RETRIES = 3;

const BACKOFF_BASE_MS = 1_000;
/** 单次等待上限：上游的 Retry-After 再长，也不让一个作业槽位干等。 */
const RETRY_WAIT_CAP_MS = 5_000;

export function backoffDelayMs(attempt: number): number {
  return BACKOFF_BASE_MS * 2 ** attempt;
}

/** 失败归类：connection / rate_limited / server 是瞬时的，可重发；其余直接上抛。 */
export type LlmRetryCode =
  | 'connection'
  | 'rate_limited'
  | 'server'
  | 'timeout'
  | 'aborted'
  | 'rejected';

export interface LlmRetryInfo {
  /** 第几次重发（从 1 起）。 */
  attempt: number;
  max: number;
  code: LlmRetryCode;
  /** 重发前的等待时长。 */
  delayMs: number;
  /** 上游的 HTTP 状态；连接失败/超时没有。 */
  status: number | undefined;
  message: string;
}

function errorHeader(err: unknown, name: string): string | undefined {
  const headers: unknown = (err as APIError)?.headers;
  if (typeof headers !== 'object' || headers === null) return undefined;
  if (headers instanceof Headers) return headers.get(name) ?? undefined;
  const record = headers as Record<string, unknown>;
  const value = record[name] ?? record[name.toLowerCase()];
  return typeof value === 'string' ? value : undefined;
}

function retryAfterMs(err: unknown): number | undefined {
  const value = errorHeader(err, 'retry-after');
  if (!value) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return seconds * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - Date.now());
}

// 不经 SDK 包装的传输层错误（非流式读 body 中途断开等）只认得出文案——仅用于「无 HTTP 状态」的失败。
const TIMEOUT_MESSAGE_RE = /timed[- ]?out|timeout|ETIMEDOUT/i;
const CONNECTION_MESSAGE_RE =
  /connection error|ECONNRESET|ECONNREFUSED|EPIPE|socket hang up|fetch failed|terminated|other side closed/i;

const RETRYABLE: ReadonlySet<LlmRetryCode> = new Set([
  'connection',
  'rate_limited',
  'server',
]);

/** 失败归类：调用方放弃 > 超时 > HTTP 状态与上游裁决（x-should-retry）> 传输层文案。 */
export function classifyLlmFailure(
  err: unknown,
  signal: AbortSignal,
): LlmRetryCode {
  if (signal.aborted || err instanceof APIUserAbortError) return 'aborted';
  if (err instanceof APIConnectionTimeoutError) return 'timeout';
  if (err instanceof APIConnectionError) return 'connection';

  const status = (err as APIError)?.status;
  if (status === undefined) {
    if (!(err instanceof Error)) return 'rejected';
    if (TIMEOUT_MESSAGE_RE.test(err.message)) return 'timeout';
    return CONNECTION_MESSAGE_RE.test(err.message) ? 'connection' : 'rejected';
  }
  const verdict = errorHeader(err, 'x-should-retry');
  if (verdict === 'false') return 'rejected';
  if (status === 429) return 'rate_limited';
  if (status >= 500) return 'server';
  // 408（请求没在期限内送达）与上游明说可重试的其余状态：当作连接类瞬时失败
  return status === 408 || verdict === 'true' ? 'connection' : 'rejected';
}

/** 这次失败要不要透明重发：瞬时失败、次数未用完、调用方没放弃；不重发 → undefined。 */
export function decideLlmRetry(
  err: unknown,
  signal: AbortSignal,
  /** 已重发的次数（首次失败时为 0）。 */
  attempt: number,
): LlmRetryInfo | undefined {
  const code = classifyLlmFailure(err, signal);
  if (!RETRYABLE.has(code) || attempt >= LLM_MAX_TRANSPARENT_RETRIES) {
    return undefined;
  }
  return {
    attempt: attempt + 1,
    max: LLM_MAX_TRANSPARENT_RETRIES,
    code,
    delayMs: Math.min(
      RETRY_WAIT_CAP_MS,
      Math.max(backoffDelayMs(attempt), retryAfterMs(err) ?? 0),
    ),
    status: (err as APIError)?.status,
    message: err instanceof Error ? err.message : String(err),
  };
}

// 流式调用重试包装：makeAttempt 每次重建完整调用（create + 消费）；首片产出后的失败不可重放，直接上抛。
// 每次重发先沿 chunk 流下行一个 upstreamRetry 信号（重试不是偷偷发生的），再经 onRetry 交给调用方记遥测。
export async function* withStreamRetry<R>(
  makeAttempt: () => AsyncGenerator<LlmStreamChunk, R, void>,
  signal: AbortSignal,
  onRetry?: (info: LlmRetryInfo) => void,
): AsyncGenerator<LlmStreamChunk, R, void> {
  for (let attempt = 0; ; attempt++) {
    let produced = false;
    const iterator = makeAttempt()[Symbol.asyncIterator]();
    try {
      for (;;) {
        const r = await iterator.next();
        if (r.done) return r.value;
        produced = true;
        yield r.value;
      }
    } catch (err) {
      const retry = produced ? undefined : decideLlmRetry(err, signal, attempt);
      if (!retry) throw err;
      onRetry?.(retry);
      yield { upstreamRetry: retry };
      await abortableDelay(retry.delayMs, signal);
    }
  }
}

/** 非流式调用重试：结果原子（无部分产出问题），同款策略。 */
export async function withRetry<R>(
  makeAttempt: () => Promise<R>,
  signal: AbortSignal,
  onRetry?: (info: LlmRetryInfo) => void,
): Promise<R> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await makeAttempt();
    } catch (err) {
      const retry = decideLlmRetry(err, signal, attempt);
      if (!retry) throw err;
      onRetry?.(retry);
      await abortableDelay(retry.delayMs, signal);
    }
  }
}
