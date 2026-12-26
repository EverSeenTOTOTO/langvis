import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import express from 'express';
import type { Express, NextFunction, Request, Response } from 'express';
import { marked } from 'marked';
import matter from 'gray-matter';
import Logger from '@/server/utils/logger';
import type { AuthPort } from '@/server/modules/user/domain/port/auth.port';
import {
  ASSET_PREFIX,
  type BlobStorePort,
} from '../blob-store/blob-store.port';

const ROOT_URL = '/kb';
// 图片资产走对象存储：/kb/assets/<sha12>.<ext> → 对象 assets/<sha12>.<ext>；只认这个形状，别的路径不碰
const ASSET_URL = /^\/assets\/([A-Za-z0-9_-]+\.[a-z0-9]{2,5})$/;

const logger = Logger.child({ source: 'KnowledgeBase' });

const escapeHtml = (text: string) =>
  text.replace(
    /[&<>"]/g,
    ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch] ?? ch,
  );

/** 目录列表页：标题 + 条目链接，没有搜索没有样式——够翻就行。非目录交给下一个中间件。 */
const listDirectory = (rootDir: string) => {
  const root = nodePath.resolve(rootDir);
  return async (req: Request, res: Response, next: NextFunction) => {
    const rel = decodeURIComponent(req.path.replace(/^\/+/, ''));
    const dir = nodePath.resolve(root, rel);
    if (dir !== root && !dir.startsWith(root + nodePath.sep)) {
      res.status(404).send(`Cannot GET ${req.path}`);
      return;
    }
    const items = await fs
      .readdir(dir, { withFileTypes: true })
      .catch(() => null);
    if (!items) {
      next();
      return;
    }
    const here = `${ROOT_URL}/${rel}`.replace(/\/$/, '');
    const segments = rel.split('/').filter(Boolean);
    const parent = `${ROOT_URL}/${segments.slice(0, -1).join('/')}`.replace(
      /\/$/,
      '',
    );
    const entries = items
      .filter(entry => !entry.name.startsWith('.'))
      .filter(entry => entry.isDirectory() || entry.name.endsWith('.md'))
      .sort((a, b) =>
        a.isDirectory() !== b.isDirectory()
          ? a.isDirectory()
            ? -1
            : 1
          : a.name.localeCompare(b.name, 'zh-CN'),
      )
      .map(entry => {
        const name = entry.isDirectory() ? `${entry.name}/` : entry.name;
        return `<li><a href="${here}/${encodeURIComponent(entry.name)}${entry.isDirectory() ? '/' : ''}">${escapeHtml(name)}</a></li>`;
      });
    const rows = [
      ...(segments.length ? [`<li><a href="${parent}/">../</a></li>`] : []),
      ...entries,
    ];
    res
      .type('html')
      .send(
        `<!doctype html><meta charset="utf-8"><title>知识库 /${escapeHtml(rel)}</title><h1>/${escapeHtml(rel)}</h1><ul>${rows.join('')}</ul>`,
      );
  };
};

// 把知识库仓库目录挂成只读文件服务：登录校验 → 目录列表 → 静态文件。
// 必须在 SSR catch-all 之前注册，鉴权与对象存储端口延迟到首个请求再取；它绕过 Nest 的 AuthGuard，登录校验自己写。
export const mountKnowledgeBase = (
  app: Express,
  rootDir: string,
  resolveAuth: () => AuthPort,
  resolveBlob: () => BlobStorePort,
) => {
  const requireLogin = async (
    req: Request,
    res: Response,
    next: NextFunction,
  ) => {
    const cookie = req.headers.cookie;
    const session = cookie
      ? await resolveAuth()
          .getSession(cookie)
          .catch(() => null)
      : null;
    if (!session) {
      res.status(401).send('Unauthorized');
      return;
    }
    next();
  };
  app.use(ROOT_URL, requireLogin);
  app.use(ROOT_URL, renderMarkdown(rootDir));
  app.use(ROOT_URL, serveAsset(resolveBlob));
  app.use(ROOT_URL, listDirectory(rootDir));
  app.use(
    ROOT_URL,
    express.static(rootDir, {
      index: false,
      extensions: ['md'],
      dotfiles: 'ignore',
      setHeaders: (res, filePath) => {
        if (filePath.endsWith('.md')) res.type('text/markdown; charset=utf-8');
      },
    }),
  );
};

// 浏览器访问 .md 渲染成 HTML（本地化的图片才看得见）；不带 text/html 的请求（curl）仍拿原文。
const renderMarkdown = (rootDir: string) => {
  const root = nodePath.resolve(rootDir);
  return async (req: Request, res: Response, next: NextFunction) => {
    // 浏览器导航会带 text/html；curl 与 fetch 默认不带——那种拿原文。express 的 accepts 对通配 Accept 判定太宽，直接看头
    const wantsHtml = (req.headers.accept ?? '').includes('text/html');
    if (!req.path.endsWith('.md') || !wantsHtml) {
      next();
      return;
    }
    const file = nodePath.resolve(
      root,
      decodeURIComponent(req.path.replace(/^\/+/, '')),
    );
    if (file !== root && !file.startsWith(root + nodePath.sep)) {
      res.status(404).send(`Cannot GET ${req.path}`);
      return;
    }
    const raw = await fs.readFile(file, 'utf8').catch(() => null);
    if (raw === null) {
      next();
      return;
    }
    const parsed = matter(raw);
    const meta = parsed.data as Record<string, unknown>;
    const metaRows = ['title', 'sourceType', 'sourceId', 'archivedAt', 'sender']
      .filter(key => meta[key] !== undefined)
      .map(
        key =>
          `<tr><th>${escapeHtml(key)}</th><td>${escapeHtml(String(meta[key]))}</td></tr>`,
      )
      .join('');
    // 返回上级目录：文字用解码后的路径，href 逐段编码（中文目录名）
    const backRel = decodeURIComponent(req.path.replace(/^\/+/, ''))
      .split('/')
      .filter(Boolean)
      .slice(0, -1);
    const back = `${ROOT_URL}/${backRel.join('/')}`;
    const backHref = `${ROOT_URL}/${backRel.map(encodeURIComponent).join('/')}`;
    res.type('html').send(
      `<!doctype html><meta charset="utf-8"><title>${escapeHtml(String(meta.title ?? req.path))}</title>
<style>body{max-width:46rem;margin:2rem auto;padding:0 1rem;font:16px/1.6 system-ui,sans-serif;color:#24292f}img{max-width:100%}pre{overflow:auto;padding:.6rem;background:#f6f8fa;border-radius:6px}code{background:#f6f8fa;padding:.1rem .3rem;border-radius:4px}table{border-collapse:collapse}th,td{padding:.2rem .6rem;border:1px solid #d0d7de;text-align:left;font-size:.9rem}a{color:#0969da}</style>
<p><a href="${backHref}/">← ${escapeHtml(back)}/</a></p>
<table>${metaRows}</table>
${marked.parse(parsed.content, { async: false })}`,
    );
  };
};

/** 图片资产：从对象存储取，按内容寻址可以长缓存。存储不可达回 503、对象不存在回 404，两者不能混。 */
const serveAsset = (resolveBlob: () => BlobStorePort) => {
  return async (req: Request, res: Response, next: NextFunction) => {
    const match = ASSET_URL.exec(req.path);
    if (!match) {
      next();
      return;
    }
    const key = `${ASSET_PREFIX}/${match[1]}`;
    let object: Awaited<ReturnType<BlobStorePort['get']>>;
    try {
      object = await resolveBlob().get(key);
    } catch (error) {
      logger.warn(`asset ${key} unavailable: ${(error as Error).message}`);
      res.status(503).send('Object storage unavailable');
      return;
    }
    if (!object) {
      res.status(404).send('Not found');
      return;
    }
    res
      .status(200)
      .type(object.contentType)
      .set('Cache-Control', 'public, max-age=31536000, immutable')
      .end(object.body);
  };
};

/** 仓库目录还没就绪时的占位挂载：同一个前缀，只回 503，目录就绪后重启即恢复。 */
export const mountKnowledgeBaseUnavailable = (
  app: Express,
  rootDir: string,
) => {
  app.use(ROOT_URL, (_req, res) => {
    res
      .status(503)
      .send(`Knowledge base unavailable: ${rootDir} does not exist`);
  });
};
