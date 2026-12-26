import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import express from 'express';
import type { AuthPort } from '@/server/modules/user/domain/port/auth.port';
import type { BlobStorePort } from '@/server/infrastructure/blob-store/blob-store.port';
import {
  mountKnowledgeBase,
  mountKnowledgeBaseUnavailable,
} from '@/server/infrastructure/knowledge-base/knowledge-base.mount';

const COOKIE = 'better-auth.session_token=ok';

describe('/kb 静态挂载 —— 只读浏览知识库', () => {
  let server: http.Server;
  let base: string;
  let dir: string;

  beforeAll(async () => {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-mount-'));
    await fs.mkdir(path.join(dir, '技术', '前端'), { recursive: true });
    await fs.mkdir(path.join(dir, '.git'), { recursive: true });
    await fs.writeFile(
      path.join(dir, '技术', '前端', 'a.md'),
      '---\ntitle: A\n---\n正文',
    );
    await fs.writeFile(
      path.join(dir, '技术', 'b.md'),
      'B ![](/kb/assets/x.webp)',
    );
    await fs.writeFile(path.join(dir, '.git', 'config'), 'secret');
    await fs.writeFile(path.join(dir, 'notes.txt'), 'not served');

    const app = express();
    mountKnowledgeBase(
      app,
      dir,
      () =>
        ({
          getSession: async (cookie: string) =>
            cookie.includes('session_token=ok') ? { user: { id: 'u1' } } : null,
        }) as unknown as AuthPort,
      () =>
        ({
          get: async (key: string) => {
            if (key === 'assets/down0000000.webp')
              throw new Error('connect ECONNREFUSED 127.0.0.1:9000');
            return key === 'assets/abc123def456.webp'
              ? { body: Buffer.from('WEBP'), contentType: 'image/webp' }
              : null;
          },
        }) as unknown as BlobStorePort,
    );
    await new Promise<void>(resolve => {
      server = app.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address() as { port: number };
    base = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    await fs.rm(dir, { recursive: true, force: true });
  });

  const get = (url: string, cookie = COOKIE) =>
    fetch(`${base}${url}`, {
      headers: cookie ? { cookie } : {},
      redirect: 'manual',
    });

  it('未登录 → 401，纯文本，不重定向', async () => {
    const res = await get('/kb', '');
    expect(res.status).toBe(401);
    expect(await res.text()).toBe('Unauthorized');
  });

  it('会话无效 → 401', async () => {
    const res = await get('/kb', 'better-auth.session_token=bad');
    expect(res.status).toBe(401);
  });

  it('目录：html 列表，目录在前、文件在后，忽略 .git 与非 md', async () => {
    const res = await get('/kb/');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    const html = await res.text();
    expect(html).toContain('href="/kb/%E6%8A%80%E6%9C%AF/"');
    expect(html).not.toContain('.git');
    expect(html).not.toContain('notes.txt');
    const sub = await (await get('/kb/技术/前端/')).text();
    expect(sub).toContain('href="/kb/技术/前端/a.md"');
    expect(sub).toContain('href="/kb/技术/"');
  });

  it('.md 原样发出，content-type 是 text/markdown，frontmatter 在正文上方', async () => {
    const res = await get('/kb/技术/前端/a.md');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/markdown');
    const body = await res.text();
    expect(body.startsWith('---\ntitle: A')).toBe(true);
    expect(body.endsWith('正文')).toBe(true);
  });

  it('浏览器（Accept: text/html）访问 .md → 渲染成 HTML：frontmatter 成表、图片成 img', async () => {
    const res = await fetch(`${base}/kb/技术/前端/a.md`, {
      headers: {
        cookie: COOKIE,
        accept: 'text/html,application/xhtml+xml,*/*;q=0.8',
      },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    const html = await res.text();
    expect(html).toContain('<th>title</th><td>A</td>');
    expect(html).toContain(
      '<a href="/kb/%E6%8A%80%E6%9C%AF/%E5%89%8D%E7%AB%AF/">← /kb/技术/前端/</a>',
    );
    const withImage = await (
      await fetch(`${base}/kb/技术/b.md`, {
        headers: { cookie: COOKIE, accept: 'text/html' },
      })
    ).text();
    expect(withImage).toContain('src="/kb/assets/x.webp"');
  });

  it('省略扩展名也能命中 .md', async () => {
    const res = await get('/kb/技术/b');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('B ![](/kb/assets/x.webp)');
  });

  it('.git 与越界路径 → 404，不泄露任何内容', async () => {
    expect((await get('/kb/.git/config')).status).toBe(404);
    const traversal = await get('/kb/%2e%2e%2f%2e%2e%2fetc/passwd');
    expect(traversal.status).toBe(404);
    expect(await traversal.text()).not.toContain('root:');
  });

  it('/kb/assets/<hash>.<ext> 从对象存储取，长缓存；不存在 404；未登录 401', async () => {
    const ok = await get('/kb/assets/abc123def456.webp');
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe('WEBP');
    expect(ok.headers.get('content-type')).toContain('image/webp');
    expect(ok.headers.get('cache-control')).toContain('immutable');
    expect((await get('/kb/assets/nope0nope0n.webp')).status).toBe(404);
    expect((await get('/kb/assets/abc123def456.webp', '')).status).toBe(401);
    // 不符合资产形状的路径不落到对象存储（交给目录列表 / static → 404）
    expect((await get('/kb/assets/')).status).toBe(404);
    expect((await get('/kb/assets/../../etc/passwd')).status).toBe(404);
  });

  it('对象存储不可达 → 503，不与「对象不存在」的 404 混淆', async () => {
    const res = await get('/kb/assets/down0000000.webp');
    expect(res.status).toBe(503);
    expect(await res.text()).toBe('Object storage unavailable');
  });

  it('仓库目录缺失时只挂 503 分支', async () => {
    const app = express();
    mountKnowledgeBaseUnavailable(app, '/nowhere');
    const probe = app.listen(0);
    await new Promise<void>(resolve => probe.on('listening', resolve));
    const { port } = probe.address() as { port: number };
    const res = await fetch(`http://127.0.0.1:${port}/kb/`);
    expect(res.status).toBe(503);
    expect(await res.text()).toContain('/nowhere');
    probe.close();
  });
});
