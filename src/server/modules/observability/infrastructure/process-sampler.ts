import { hostname } from 'node:os';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import {
  Inject,
  Injectable,
  type OnApplicationBootstrap,
  type OnApplicationShutdown,
} from '@nestjs/common';
import {
  REDIS_PORT,
  type RedisPort,
} from '@/server/infrastructure/redis/redis.port';
import { observabilityPolicy } from '@/server/shared/observability-policy';
import { jobHealth } from '@/server/shared/job-health';
import { signals } from '@/server/shared/signal';
import { RUN_RECORD_REPOSITORY } from '../observability.di-tokens';
import type { RunRecordRepositoryPort } from '../domain/port/run-record.repository.port';
import { RunRecorder } from '../application/run-recorder';

/** 健康快照里一个实例的进程指标——只有当下值，不留历史（基线决策 9）。 */
export interface InstanceSnapshot {
  instanceId: string;
  startedAt: string;
  uptimeSec: number;
  memory: { rss: number; heapUsed: number; external: number };
  eventLoop: { p50Ms: number; p95Ms: number; maxMs: number };
  queueDepth: number;
  jobs: {
    terminalSinceStart: Record<string, number>;
    lastReclaimedAt: string | null;
  };
  observability: {
    recordsLost: number;
    /** 终态刷写超过 flushTimeoutMs 的次数：持续 > 0 就是库在拖作业终态。 */
    flushTimeouts: number;
    lastFlushMs: number | null;
    runningOrphans: number;
  };
  http: Array<{ route: string; status: number; count: number }>;
}

const KEY_PREFIX = 'obs:instance:';

/** 进程采样：事件循环延迟、内存、HTTP 计数、队列深度、终态计数——每 10 秒发布到 Redis，30 秒 TTL。 */
@Injectable()
export class ProcessSampler
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly instanceId = `${hostname()}:${process.pid}`;
  private readonly startedAt = new Date();
  private readonly histogram = monitorEventLoopDelay({
    resolution: observabilityPolicy.eventLoopResolutionMs,
  });
  private readonly terminal: Record<string, number> = {};
  private readonly http = new Map<string, number>();
  private readonly unsubscribes: Array<() => void> = [];
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    @Inject(REDIS_PORT) private readonly redis: RedisPort,
    @Inject(RUN_RECORD_REPOSITORY)
    private readonly repo: RunRecordRepositoryPort,
    @Inject(RunRecorder) private readonly recorder: RunRecorder,
  ) {
    this.histogram.enable();
    this.unsubscribes.push(
      signals.on('http.response', ({ route, statusCode, path }) => {
        if (!path.startsWith('/api/')) return;
        const key = `${route} ${statusCode ?? 0}`;
        this.http.set(key, (this.http.get(key) ?? 0) + 1);
        // 路由模板有限，但带 id 的退化路径不是：按次数淘汰，别让它长。
        if (this.http.size > observabilityPolicy.httpRoutesMax) {
          const least = [...this.http.entries()].sort((a, b) => a[1] - b[1])[0];
          if (least) this.http.delete(least[0]);
        }
      }),
      signals.on('job.ended', ({ status }) => {
        this.terminal[status] = (this.terminal[status] ?? 0) + 1;
      }),
    );
  }

  onApplicationBootstrap(): void {
    this.start();
  }

  start(): void {
    this.timer = setInterval(
      () => void this.publish().catch(() => undefined),
      observabilityPolicy.samplerIntervalMs,
    );
    this.timer.unref();
    void this.publish().catch(() => undefined);
  }

  private async publish(): Promise<void> {
    const snapshot = await this.snapshot();
    await this.redis.command.set(
      `${KEY_PREFIX}${this.instanceId}`,
      JSON.stringify(snapshot),
      'EX',
      observabilityPolicy.instanceTtlSeconds,
    );
  }

  async snapshot(): Promise<InstanceSnapshot> {
    const ms = (ns: number) => Math.round(ns / 1e4) / 1e2;
    const memory = process.memoryUsage();
    return {
      instanceId: this.instanceId,
      startedAt: this.startedAt.toISOString(),
      uptimeSec: Math.round(process.uptime()),
      memory: {
        rss: memory.rss,
        heapUsed: memory.heapUsed,
        external: memory.external,
      },
      eventLoop: {
        p50Ms: ms(this.histogram.percentile(50)),
        p95Ms: ms(this.histogram.percentile(95)),
        maxMs: ms(this.histogram.max),
      },
      queueDepth: jobHealth.queueDepth,
      jobs: {
        terminalSinceStart: { ...this.terminal },
        lastReclaimedAt: jobHealth.lastReclaimedAt?.toISOString() ?? null,
      },
      observability: {
        recordsLost: this.recorder.recordsLost,
        flushTimeouts: this.recorder.flushTimeouts,
        lastFlushMs: this.recorder.lastFlushMs,
        runningOrphans: await this.repo
          .countRunningOrphans(new Date(Date.now() - 3600_000))
          .catch(() => 0),
      },
      http: [...this.http.entries()]
        .map(([key, count]) => {
          const [route, status] = key.split(' ');
          return { route, status: Number(status), count };
        })
        .sort((a, b) => b.count - a.count)
        .slice(0, 20),
    };
  }

  /** 全部实例的快照：过期键 Redis 自己删了，读到的都是活着的。 */
  async readAll(): Promise<InstanceSnapshot[]> {
    const keys = await this.redis.command.keys(`${KEY_PREFIX}*`);
    if (keys.length === 0) return [];
    const values = await this.redis.command.mget(...keys);
    const out: InstanceSnapshot[] = [];
    for (const value of values) {
      if (!value) continue;
      try {
        out.push(JSON.parse(value));
      } catch {
        // 半截 JSON 当没有
      }
    }
    return out;
  }

  onApplicationShutdown(): void {
    if (this.timer) clearInterval(this.timer);
    for (const off of this.unsubscribes) off();
    this.histogram.disable();
  }
}
