import {
  compareSeq,
  type JobStreamReader,
  type JobStreamStore,
  type StreamEntry,
} from '../domain/port/job-stream.port';
import type { EnrichedEvent } from '@/shared/types/events';

interface StreamState {
  entries: StreamEntry[];
  expiresAt: number | null;
}

// 内存实现(单测/单实例无 Redis 时用):语义与 Redis 实现对齐——seq 单调、since 开区间、TTL、阻塞读。
export class MemoryJobStreamStore implements JobStreamStore {
  private readonly streams = new Map<string, StreamState>();
  private counter = 0;
  private waiters = new Set<{
    jobId: string;
    wake: () => void;
  }>();

  async append(jobId: string, events: EnrichedEvent[]): Promise<StreamEntry[]> {
    if (events.length === 0) return [];
    const state = this.live(jobId) ?? { entries: [], expiresAt: null };
    const appended = events.map(event => ({
      seq: `${++this.counter}-0`,
      event,
    }));
    state.entries.push(...appended);
    this.streams.set(jobId, state);
    for (const w of this.waiters) if (w.jobId === jobId) w.wake();
    return appended;
  }

  async read(
    jobId: string,
    opts: { since?: string; count?: number } = {},
  ): Promise<StreamEntry[]> {
    const state = this.live(jobId);
    if (!state) return [];
    const rest = opts.since
      ? state.entries.filter(e => compareSeq(e.seq, opts.since!) > 0)
      : state.entries;
    return rest.slice(0, opts.count ?? rest.length);
  }

  async firstSeq(jobId: string): Promise<string | null> {
    return this.live(jobId)?.entries[0]?.seq ?? null;
  }

  openReader(): Promise<JobStreamReader> {
    return Promise.resolve(new MemoryReader(this));
  }

  async expire(jobId: string, ttlSeconds: number): Promise<void> {
    const state = this.streams.get(jobId);
    if (state) state.expiresAt = Date.now() + ttlSeconds * 1000;
  }

  /** 惰性过期:读时清理。 */
  private live(jobId: string): StreamState | undefined {
    const state = this.streams.get(jobId);
    if (!state) return undefined;
    if (state.expiresAt !== null && state.expiresAt <= Date.now()) {
      this.streams.delete(jobId);
      return undefined;
    }
    return state;
  }

  async readBlock(
    jobId: string,
    since: string,
    blockMs: number,
  ): Promise<StreamEntry[]> {
    const ready = await this.read(jobId, { since });
    if (ready.length > 0) return ready;
    return new Promise<StreamEntry[]>(resolve => {
      // 两个出口(append 唤醒/超时)共用同一个收尾,幂等。
      const finish = () => {
        clearTimeout(timer);
        this.waiters.delete(waiter);
        void this.read(jobId, { since }).then(resolve);
      };
      const waiter = { jobId, wake: finish };
      const timer = setTimeout(finish, blockMs);
      this.waiters.add(waiter);
    });
  }
}

class MemoryReader implements JobStreamReader {
  constructor(private readonly store: MemoryJobStreamStore) {}

  read(jobId: string, since: string, blockMs: number): Promise<StreamEntry[]> {
    return this.store.readBlock(jobId, since, blockMs);
  }

  async close(): Promise<void> {}
}
