import type { EnrichedEvent, RunEvent } from '@/shared/types/events';

/** 流条目:seq 单调(Redis Stream 条目 id),客户端回传最后一条作续传游标。 */
export interface StreamEntry {
  seq: string;
  event: EnrichedEvent;
}

export interface JobStreamReader {
  /** 阻塞读:返回 seq 严格大于 since 的条目;阻塞超时返回空数组。独占一条连接。 */
  read(jobId: string, since: string, blockMs: number): Promise<StreamEntry[]>;
  close(): Promise<void>;
}

// 作业输出流(热缓冲):事实源是 Postgres,这里只承载可续传的实时视图;终态后按 TTL 回收。
export interface JobStreamStore {
  /** 追加(带近似长度上限防膨胀),返回带 seq 的条目。 */
  append(jobId: string, events: EnrichedEvent[]): Promise<StreamEntry[]>;
  /** 非阻塞范围读:seq 严格大于 since(省略=从头)。流不存在/已过期 → 空数组。 */
  read(
    jobId: string,
    opts?: { since?: string; count?: number },
  ): Promise<StreamEntry[]>;
  /** 流上最早的 seq;流不存在 → null(用于判断游标是否已低于流头)。 */
  firstSeq(jobId: string): Promise<string | null>;
  openReader(): Promise<JobStreamReader>;
  /** 终态后设 TTL:窗口期内仍可续传,过期自动清理。 */
  expire(jobId: string, ttlSeconds: number): Promise<void>;
}

const parseSeq = (seq: string): [number, number] => {
  const [ms, n] = seq.split('-');
  return [Number(ms), Number(n ?? 0)];
};

/** seq 先后比较(-1/0/1)。条目 id 形如 <ms>-<序号>,两段皆按数值比——字符串字典序在同毫秒内会排错。 */
export function compareSeq(a: string, b: string): number {
  const [aMs, aN] = parseSeq(a);
  const [bMs, bN] = parseSeq(b);
  return aMs - bMs || aN - bN;
}

/** 终态事件类型:必为流上最后一条(客户端据此收尾在途条目)。 */
export const TERMINAL_EVENT_TYPES = new Set([
  'final',
  'cancelled',
  'error',
  'interrupted',
]);

export const isTerminalEvent = (event: RunEvent): boolean =>
  TERMINAL_EVENT_TYPES.has(event.type);
