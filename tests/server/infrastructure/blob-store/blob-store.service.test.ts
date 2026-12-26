import { afterAll, describe, expect, it } from 'vitest';
import '@/server/load-env';
import { BlobStoreService } from '@/server/infrastructure/blob-store/blob-store.service';

// 对着真实对象存储跑（本地经隧道连服务器上的 RustFS）；没配 LANGVIS_OSS_* 就整组跳过
const configured = Boolean(
  process.env['LANGVIS_OSS_ENDPOINT'] &&
    process.env['LANGVIS_OSS_ACCESS_KEY'] &&
    process.env['LANGVIS_OSS_SECRET_KEY'],
);
const store = new BlobStoreService();
const key = 'assets/test-probe.txt';

describe.runIf(configured)('BlobStoreService —— S3 兼容对象存储', () => {
  afterAll(async () => {
    await fetch(
      `${process.env['LANGVIS_OSS_ENDPOINT']}/${process.env['LANGVIS_OSS_BUCKET']}/${key}`,
      {
        method: 'DELETE',
      },
    ).catch(() => undefined);
  });

  it('ensure bucket 幂等；put 后 get 拿到同样的字节与 content-type；不存在为 null', async () => {
    await store.onModuleInit();
    await store.put(key, Buffer.from('hello blob'), 'text/plain');
    const got = await store.get(key);
    expect(got?.body.toString()).toBe('hello blob');
    expect(got?.contentType).toContain('text/plain');
    expect(await store.get('assets/does-not-exist.bin')).toBeNull();
  });
});
