import { Inject, Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/database.service';
import { RedisService } from '../redis/redis.service';
import type { HealthPort } from './health.port';

@Injectable()
export class HealthService implements HealthPort {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(RedisService) private readonly redis: RedisService,
  ) {}

  async check(): Promise<{ ok: boolean; db: boolean; redis: boolean }> {
    const redis = await this.redis.command
      .ping()
      .then(() => true)
      .catch(() => false);
    const db = this.db.isInitialized;
    return { ok: db && redis, db, redis };
  }
}
