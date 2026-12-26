import { describe, expect, it, vi } from 'vitest';
import type { Redis } from 'ioredis';
import { ArchiveLock } from '@/server/infrastructure/knowledge-repo/archive-lock';
import { KnowledgeRepoError } from '@/server/infrastructure/knowledge-repo/knowledge-repo.port';

const fakeRedis = (setResult: 'OK' | null) => {
  const command = {
    set: vi.fn(async () => setResult),
    eval: vi.fn(async () => 1),
  } as unknown as Redis;
  return { command, lock: new ArchiveLock({ command } as never) };
};

describe('ArchiveLock —— 归档互斥', () => {
  it('拿到锁返回 token，SET 带 NX 与 TTL', async () => {
    const { command, lock } = fakeRedis('OK');
    const token = await lock.acquire();
    expect(token).toMatch(/^[0-9a-f-]{36}$/);
    expect(command.set).toHaveBeenCalledWith(
      'langvis:docarchive',
      token,
      'PX',
      600_000,
      'NX',
    );
  });

  it('已被占用 → archive_busy，不等待', async () => {
    const { lock } = fakeRedis(null);
    await expect(lock.acquire()).rejects.toMatchObject({
      category: 'archive_busy',
    });
    expect(await lock.acquire().catch(e => e)).toBeInstanceOf(
      KnowledgeRepoError,
    );
  });

  it('release 用比对 token 的脚本，只释放自己那次加的锁', async () => {
    const { command, lock } = fakeRedis('OK');
    const token = await lock.acquire();
    await lock.release(token);
    expect(command.eval).toHaveBeenCalledWith(
      expect.stringContaining('redis.call'),
      1,
      'langvis:docarchive',
      token,
    );
  });
});
