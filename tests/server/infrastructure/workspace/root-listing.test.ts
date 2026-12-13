import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { promises as fs } from 'fs';
import path from 'path';
import os from 'os';
import { renderRootListing } from '@/server/infrastructure/workspace/root-listing';

// 会话环境里的工作区一览：只列根这一层，目录带 `/`，依赖与构建产物不列。

let root: string;
let wide: string;

beforeAll(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'langvis-root-'));
  await fs.mkdir(path.join(root, 'src', 'server'), { recursive: true });
  await fs.mkdir(path.join(root, 'node_modules', 'left-pad'), {
    recursive: true,
  });
  await fs.writeFile(path.join(root, 'src', 'a.ts'), 'x');
  await fs.writeFile(path.join(root, 'README.md'), 'z');

  wide = await fs.mkdtemp(path.join(os.tmpdir(), 'langvis-root-wide-'));
  for (let i = 0; i < 83; i++) {
    await fs.writeFile(path.join(wide, `f${String(i).padStart(3, '0')}`), '');
  }
});

afterAll(async () => {
  await fs.rm(root, { recursive: true, force: true });
  await fs.rm(wide, { recursive: true, force: true });
});

describe('renderRootListing', () => {
  it('只列根这一层：文件原样、目录带斜杠、按名排序；依赖目录不列', async () => {
    const out = await renderRootListing(root);
    expect(out).toBe(
      [
        'Workspace root (2 entries; dependencies and build output hidden):',
        'README.md',
        'src/',
      ].join('\n'),
    );
    expect(out).not.toContain('a.ts');
    expect(out).not.toContain('node_modules');
  });

  it('超过 80 项：截断并注明还有多少', async () => {
    const out = await renderRootListing(wide);
    const lines = out.split('\n');
    expect(lines).toHaveLength(1 + 80 + 1);
    expect(lines.at(-1)).toBe('… 3 more');
  });

  it('不可读路径返回一行说明，不抛', async () => {
    const out = await renderRootListing(
      path.join(root, 'README.md', 'not-a-dir'),
    );
    expect(out).toBe('Workspace root: unreadable');
  });
});
