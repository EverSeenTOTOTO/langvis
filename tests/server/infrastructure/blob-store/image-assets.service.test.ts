import { afterEach, describe, expect, it, vi } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { BlobStorePort } from '@/server/infrastructure/blob-store/blob-store.port';
import { ImageAssetsService } from '@/server/infrastructure/blob-store/image-assets.service';

const hasFfmpeg = (() => {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const fakeBlob = () => {
  const puts: Array<{ key: string; contentType: string; size: number }> = [];
  const blob: BlobStorePort = {
    put: async (key, body, contentType) => {
      puts.push({ key, contentType, size: body.length });
    },
    get: async () => null,
  };
  return { blob, puts };
};

describe('ImageAssetsService —— 下载 → WebP → 内容寻址', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('成功的图：按内容哈希命名存进 assets/，返回 /kb/assets 路径与字节数', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(Buffer.from('PNGDATA'), {
            headers: { 'content-type': 'image/png' },
          }),
      ),
    );
    const { blob, puts } = fakeBlob();
    const out = await new ImageAssetsService(blob).storeImage(
      'https://x/a.png',
    );
    expect(out?.path).toMatch(/^\/kb\/assets\/[0-9a-f]{12}\.(webp|png)$/);
    expect(out?.bytes).toBeGreaterThan(0);
    expect(puts[0].key).toBe(out!.path.slice('/kb/'.length));
  });

  it('同一张图两次落同一个键（内容寻址）', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(Buffer.from('SAME'), {
            headers: { 'content-type': 'image/png' },
          }),
      ),
    );
    const { blob, puts } = fakeBlob();
    const service = new ImageAssetsService(blob);
    const a = await service.storeImage('https://x/a.png');
    const b = await service.storeImage('https://x/b.png');
    expect(a?.path).toBe(b?.path);
    expect(puts).toHaveLength(2);
  });

  it('HTTP 失败、超过 5 MB、fetch 抛错都返回 null，不写对象', async () => {
    const { blob, puts } = fakeBlob();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('nope', { status: 404 })),
    );
    expect(
      await new ImageAssetsService(blob).storeImage('https://x/missing.png'),
    ).toBeNull();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(Buffer.alloc(5 * 1024 * 1024 + 1), {
            headers: { 'content-type': 'image/png' },
          }),
      ),
    );
    expect(
      await new ImageAssetsService(blob).storeImage('https://x/huge.png'),
    ).toBeNull();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('ECONNREFUSED');
      }),
    );
    expect(
      await new ImageAssetsService(blob).storeImage('https://x/dead.png'),
    ).toBeNull();
    expect(puts).toHaveLength(0);
  });

  it.runIf(hasFfmpeg)('真图：png 下载后以 webp 落地', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'img-'));
    const png = path.join(dir, 'a.png');
    execFileSync('ffmpeg', [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=160x120',
      '-frames:v',
      '1',
      png,
    ]);
    const bytes = await fs.readFile(png);
    await fs.rm(dir, { recursive: true, force: true });
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(new Uint8Array(bytes), {
            headers: { 'content-type': 'image/png' },
          }),
      ),
    );
    const { blob, puts } = fakeBlob();
    const out = await new ImageAssetsService(blob).storeImage(
      'https://x/a.png',
    );
    expect(out?.path).toMatch(/\.webp$/);
    expect(puts[0].contentType).toBe('image/webp');
  });
});
