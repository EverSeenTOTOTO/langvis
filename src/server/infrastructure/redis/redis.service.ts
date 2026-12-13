import {
  Injectable,
  OnApplicationShutdown,
  OnModuleInit,
} from '@nestjs/common';
import Redis from 'ioredis';
import Logger from '@/server/utils/logger';
import type { RedisPort } from './redis.port';

const CONNECT_TIMEOUT_MS = 10_000;

// Redis 是作业脊柱的硬依赖(流缓冲/控制路由):启动等就绪、失败即 fail fast(同 PG 纪律)。
@Injectable()
export class RedisService
  implements RedisPort, OnModuleInit, OnApplicationShutdown
{
  private readonly logger = Logger.child({ source: 'RedisService' });
  private readonly shared: Redis;
  private readonly readyPromise: Promise<void>;

  constructor() {
    const host = process.env.VITE_REDIS_HOST ?? '127.0.0.1';
    const port = Number(process.env.VITE_REDIS_PORT ?? 6379);
    this.logger.info(`Connecting to Redis (${host}:${port})...`);
    this.shared = new Redis({
      host,
      port,
      connectTimeout: CONNECT_TIMEOUT_MS,
      // 断连期间命令直接失败而非无限排队——作业流写入卡死比报错更糟(租约会先过期)。
      enableOfflineQueue: false,
      retryStrategy: times => Math.min(times * 200, 2000),
    });
    this.shared.on('error', err =>
      this.logger.warn(`Redis connection error: ${err.message}`),
    );
    // 就绪或超时任一先到即清定时器(注意:this.readyPromise 在赋值完成前不可引用)。
    let clearTimer!: () => void;
    this.readyPromise = new Promise<void>((resolve, reject) => {
      this.shared.once('ready', () => {
        this.logger.info(`Redis ready (${host}:${port})`);
        resolve();
      });
      const timer = setTimeout(
        () =>
          reject(new Error(`Redis not ready within ${CONNECT_TIMEOUT_MS}ms`)),
        CONNECT_TIMEOUT_MS,
      );
      timer.unref();
      clearTimer = () => clearTimeout(timer);
    });
    this.readyPromise.then(clearTimer, clearTimer);
  }

  async onModuleInit(): Promise<void> {
    await this.readyPromise;
  }

  get command(): Redis {
    return this.shared;
  }

  openReadConnection(): Redis {
    return this.shared.duplicate({ maxRetriesPerRequest: null });
  }

  openPubSubConnection(): Redis {
    return this.shared.duplicate();
  }

  async onApplicationShutdown(): Promise<void> {
    await this.shared.quit().catch(() => this.shared.disconnect());
    this.logger.info('Redis connection closed');
  }
}
