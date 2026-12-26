import { describe, expect, it, vi } from 'vitest';
import {
  extractImageRefs,
  localizeImages,
  rewriteImageRefs,
} from '@/server/modules/agent/implementations/tools/DocumentArchive/images';

const BODY = [
  '# 标题',
  '![a](https://img.example.com/a.png)',
  '![b](https://img.example.com/b.png "标题文字")',
  '<img src="https://img.example.com/c.png">', // HTML 残片不是 markdown 图片，不碰
  '![inline](data:image/png;base64,AAAA)',
  '![local](/kb/assets/abc.webp)',
  '![again](https://img.example.com/a.png)',
  '[链接不是图](https://img.example.com/a.png)',
].join('\n');

describe('extractImageRefs / rewriteImageRefs', () => {
  it('只收 http(s) 的 markdown 图片，去重，不碰 data:、本地与链接', () => {
    expect(extractImageRefs(BODY)).toEqual([
      'https://img.example.com/a.png',
      'https://img.example.com/b.png',
    ]);
  });

  it('resolve 返回路径的换成 ![](path)，返回 null 的整段保留', () => {
    const out = rewriteImageRefs(BODY, url =>
      url.endsWith('a.png') ? '/kb/assets/aaa.webp' : null,
    );
    expect(out).toContain('![](/kb/assets/aaa.webp)');
    expect(out).toContain('![b](https://img.example.com/b.png "标题文字")');
    expect(out).toContain('![inline](data:image/png;base64,AAAA)');
    expect(out).toContain('![local](/kb/assets/abc.webp)');
    expect(out).toContain('[链接不是图](https://img.example.com/a.png)');
  });
});

describe('localizeImages —— 单张失败不影响其他，整篇有上限', () => {
  it('成功与失败分别记账，正文按结果改写', async () => {
    const store = vi.fn(async (url: string) =>
      url.includes('dead')
        ? null
        : { path: `/kb/assets/${url.length}.webp`, bytes: 100 },
    );
    const result = await localizeImages({
      body: '![a](https://x/a.png) ![b](https://x/dead.png)',
      store,
    });
    expect(result.saved).toEqual(['https://x/a.png']);
    expect(result.failed).toEqual(['https://x/dead.png']);
    expect(result.body).toBe(
      '![](/kb/assets/15.webp) ![b](https://x/dead.png)',
    );
    expect(store).toHaveBeenCalledTimes(2);
  });

  it('累计字节超过整篇上限后，剩下的保留远端链接并计入 skipped', async () => {
    const store = vi.fn(async () => ({ path: '/kb/assets/x.webp', bytes: 60 }));
    const result = await localizeImages({
      body: '![1](https://x/1.png) ![2](https://x/2.png) ![3](https://x/3.png)',
      store,
      maxTotalBytes: 100,
      concurrency: 1,
    });
    expect(result.saved).toHaveLength(2);
    expect(result.skipped).toBe(1);
    expect(store).toHaveBeenCalledTimes(2);
    expect(result.body).toContain('![3](https://x/3.png)');
  });

  it('并发受 concurrency 约束', async () => {
    let inFlight = 0;
    let peak = 0;
    const store = async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise(r => setTimeout(r, 5));
      inFlight -= 1;
      return { path: '/kb/assets/x.webp', bytes: 1 };
    };
    await localizeImages({
      body: Array.from(
        { length: 7 },
        (_, i) => `![${i}](https://x/${i}.png)`,
      ).join(' '),
      store,
      concurrency: 3,
    });
    expect(peak).toBeLessThanOrEqual(3);
  });
});
