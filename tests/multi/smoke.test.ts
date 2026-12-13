import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawnServer, stopServer, waitHealthy } from '../helpers/server-child';

// 多实例冒烟:子进程起真实 server(LANGVIS_ENV_FILE 给独立 PORT),等 /api/health 就绪。
// 同进程起不了两个实例(typeorm-transactional 全局注册冲突),多实例验证只能走子进程——这是那条路的地基。

let server: Awaited<ReturnType<typeof spawnServer>>;

beforeAll(async () => {
  server = await spawnServer('smoke', 3900 + Math.floor(Math.random() * 500));
});

afterAll(async () => {
  await stopServer(server);
});

describe('多实例地基:子进程 server', () => {
  it('LANGVIS_ENV_FILE 指定端口起服务;health 报 DB+Redis 就绪;鉴权栈生效', async () => {
    const health = (await waitHealthy(server)) as {
      ok: boolean;
      db: boolean;
      redis: boolean;
    };
    expect(health).toEqual({ ok: true, db: true, redis: true });

    const protectedRes = await fetch(
      `${server.base}/api/conversation/workspace`,
    );
    expect(protectedRes.status).toBe(401);
  });
});
