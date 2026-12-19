import { Inject } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { REDIS_PORT } from '@/server/infrastructure/redis/redis.port';
import type { RedisPort } from '@/server/infrastructure/redis/redis.port';
import type {
  JobStreamReader,
  JobStreamStore,
  StreamEntry,
} from '../domain/port/job-stream.port';
import type { EnrichedEvent } from '@/shared/types/events';
import { jobPolicy } from '../domain/job-policy';
const FIELD = 'e';

const keyOf = (jobId: string) => `job:${jobId}:events`;

const toEntry = ([seq, fields]: [string, string[]]): StreamEntry => ({
  seq,
  event: JSON.parse(fields[fields.indexOf(FIELD) + 1]!) as EnrichedEvent,
});

export class RedisJobStreamStore implements JobStreamStore {
  constructor(@Inject(REDIS_PORT) private readonly redis: RedisPort) {}

  async append(jobId: string, events: EnrichedEvent[]): Promise<StreamEntry[]> {
    if (events.length === 0) return [];
    const pipeline = this.redis.command.pipeline();
    for (const event of events) {
      pipeline.call(
        'XADD',
        keyOf(jobId),
        'MAXLEN',
        '~',
        jobPolicy.streamMaxLen,
        '*',
        FIELD,
        JSON.stringify(event),
      );
    }
    const results = await pipeline.exec();
    if (!results || results.length !== events.length) {
      throw new Error(
        `XADD pipeline returned ${results?.length} results for ${events.length} events`,
      );
    }
    for (const [err] of results) if (err) throw err;
    return events.map((event, i) => ({
      seq: String(results[i]![1]),
      event,
    }));
  }

  async read(
    jobId: string,
    opts: { since?: string; count?: number } = {},
  ): Promise<StreamEntry[]> {
    // since 取开区间(前缀 '('):客户端已处理到 since,不重发。
    const rows = (await this.redis.command.call(
      'XRANGE',
      keyOf(jobId),
      opts.since ? `(${opts.since}` : '-',
      '+',
      'COUNT',
      opts.count ?? 1000,
    )) as Array<[string, string[]]>;
    return rows.map(toEntry);
  }

  async firstSeq(jobId: string): Promise<string | null> {
    const rows = (await this.redis.command.call(
      'XRANGE',
      keyOf(jobId),
      '-',
      '+',
      'COUNT',
      1,
    )) as Array<[string, string[]]>;
    return rows[0]?.[0] ?? null;
  }

  async openReader(): Promise<JobStreamReader> {
    const conn = this.redis.openReadConnection();
    await new Promise<void>((resolve, reject) => {
      conn.once('ready', resolve);
      conn.once('error', reject);
    });
    return new RedisReader(conn);
  }

  async expire(jobId: string, ttlSeconds: number): Promise<void> {
    await this.redis.command.expire(keyOf(jobId), ttlSeconds);
  }
}

class RedisReader implements JobStreamReader {
  constructor(private readonly conn: Redis) {}

  async read(
    jobId: string,
    since: string,
    blockMs: number,
  ): Promise<StreamEntry[]> {
    const res = (await this.conn.call(
      'XREAD',
      'BLOCK',
      blockMs,
      'STREAMS',
      keyOf(jobId),
      since,
    )) as Array<[string, Array<[string, string[]]>]> | null;
    if (!res) return [];
    return (res[0]?.[1] ?? []).map(toEntry);
  }

  /** 阻塞中的连接无法优雅 quit——直接断开。 */
  async close(): Promise<void> {
    this.conn.disconnect();
  }
}
