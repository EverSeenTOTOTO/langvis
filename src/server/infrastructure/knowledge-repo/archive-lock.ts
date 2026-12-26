import { randomUUID } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import Logger from '@/server/utils/logger';
import { REDIS_PORT, type RedisPort } from '../redis/redis.port';
import { KnowledgeRepoError } from './knowledge-repo.port';

const LOCK_KEY = 'langvis:docarchive';
/** 覆盖最慢的一次归档；持有者崩溃后锁到点自动释放，不会永久占住。 */
const LOCK_TTL_MS = 600_000;

// 只释放自己那次加的锁：TTL 到期后别人可能已经持锁，不能误删
const RELEASE_SCRIPT = `if redis.call('get', KEYS[1]) == ARGV[1] then
  return redis.call('del', KEYS[1])
end
return 0`;

/** 归档互斥：同一时刻只有一个归档动 git；拿不到锁立即失败，不等待、不排队。 */
@Injectable()
export class ArchiveLock {
  private readonly logger = Logger.child({ source: 'ArchiveLock' });

  constructor(@Inject(REDIS_PORT) private readonly redis: RedisPort) {}

  async acquire(): Promise<string> {
    const token = randomUUID();
    const acquired = await this.redis.command.set(
      LOCK_KEY,
      token,
      'PX',
      LOCK_TTL_MS,
      'NX',
    );
    if (acquired !== 'OK') {
      throw new KnowledgeRepoError(
        'archive_busy',
        '另一个归档正在进行，稍后再试',
      );
    }
    return token;
  }

  async release(token: string): Promise<void> {
    try {
      await this.redis.command.eval(RELEASE_SCRIPT, 1, LOCK_KEY, token);
    } catch (error) {
      this.logger.error(`release failed: ${(error as Error).message}`);
    }
  }
}
