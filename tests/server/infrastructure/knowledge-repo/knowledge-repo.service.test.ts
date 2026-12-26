import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { ArchiveLock } from '@/server/infrastructure/knowledge-repo/archive-lock';
import type { KnowledgeRepoPort } from '@/server/infrastructure/knowledge-repo/knowledge-repo.port';
import { KnowledgeRepoService } from '@/server/infrastructure/knowledge-repo/knowledge-repo.service';

const run = promisify(execFile);
const git = (cwd: string, ...args: string[]) =>
  run('git', args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@test',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@test',
    },
  });

/** 真实的仓库 + 裸远端：git 行为不打桩，只断言我们的调用结果与失败类别。 */
async function makeRepo(): Promise<{
  service: KnowledgeRepoPort;
  dir: string;
  remote: string;
}> {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-repo-'));
  const remote = path.join(tmp, 'remote.git');
  const dir = path.join(tmp, 'clone');
  await git(tmp, 'init', '--bare', '-b', 'main', remote);
  await git(tmp, 'clone', remote, dir);
  await fs.writeFile(path.join(dir, 'README.md'), '# kb\n');
  await git(dir, 'add', '-A');
  await git(dir, 'commit', '-m', 'init');
  await git(dir, 'push', '-u', 'origin', 'main');
  process.env['LANGVIS_DOCUMENT_REPO_DIR'] = dir;
  process.env['LANGVIS_DOCUMENT_REPO_BRANCH'] = 'main';
  const service = new KnowledgeRepoService({} as ArchiveLock);
  return { service, dir, remote };
}

describe('KnowledgeRepoService —— 就绪检查（只为 fail fast）', () => {
  it('目录不存在 → repo_unavailable', async () => {
    process.env['LANGVIS_DOCUMENT_REPO_DIR'] = path.join(
      os.tmpdir(),
      'kb-missing-',
      Date.now().toString(),
    );
    const service = new KnowledgeRepoService({} as ArchiveLock);
    await expect(service.assertReady()).rejects.toMatchObject({
      category: 'repo_unavailable',
    });
  });

  it('目录在但没有 .git → repo_unavailable', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'kb-nogit-'));
    process.env['LANGVIS_DOCUMENT_REPO_DIR'] = dir;
    const service = new KnowledgeRepoService({} as ArchiveLock);
    await expect(service.assertReady()).rejects.toMatchObject({
      category: 'repo_unavailable',
    });
  });

  it('分支与配置不符 → repo_unavailable', async () => {
    const { dir } = await makeRepo();
    process.env['LANGVIS_DOCUMENT_REPO_BRANCH'] = 'other';
    const other = new KnowledgeRepoService({} as ArchiveLock);
    await expect(other.assertReady()).rejects.toMatchObject({
      category: 'repo_unavailable',
    });
    await fs.rm(path.dirname(dir), { recursive: true, force: true });
  });
});

describe('KnowledgeRepoService —— 工作区、同步与复位', () => {
  let repo: Awaited<ReturnType<typeof makeRepo>>;
  beforeEach(async () => {
    repo = await makeRepo();
  });

  it('工作区干净时 assertClean 通过；有改动 → repo_dirty', async () => {
    await repo.service.assertClean();
    await fs.writeFile(path.join(repo.dir, 'README.md'), 'dirty');
    await expect(repo.service.assertClean()).rejects.toMatchObject({
      category: 'repo_dirty',
    });
  });

  it('远端有新提交且本地干净 → pull --rebase 快进成功', async () => {
    const other = path.join(path.dirname(repo.dir), 'other');
    await git(path.dirname(repo.dir), 'clone', repo.remote, other);
    await fs.writeFile(path.join(other, 'README.md'), 'remote change');
    await git(other, 'commit', '-am', 'remote');
    await git(other, 'push');
    await repo.service.pull();
    expect(
      await fs.readFile(path.join(repo.dir, 'README.md'), 'utf8'),
    ).toContain('remote change');
  });

  it('pull --rebase 撞上远端新提交 → 复位并报 rebase_conflict', async () => {
    // 远端先进一步，本地也改同一处：拉取必然冲突
    const other = path.join(path.dirname(repo.dir), 'other');
    await git(path.dirname(repo.dir), 'clone', repo.remote, other);
    await fs.writeFile(path.join(other, 'README.md'), 'remote change');
    await git(other, 'commit', '-am', 'remote');
    await git(other, 'push');
    await fs.writeFile(path.join(repo.dir, 'README.md'), 'local change');
    await git(repo.dir, 'commit', '-am', 'local');
    await expect(repo.service.pull()).rejects.toMatchObject({
      category: 'rebase_conflict',
    });
    const status = await git(repo.dir, 'status', '--porcelain');
    expect(status.stdout.trim()).toBe('');
  });

  it('restore 回到给定 HEAD：本地提交被撤、未跟踪文件被清', async () => {
    const head = await repo.service.currentHead();
    await repo.service.writeFile('技术/x.md', 'hi');
    await repo.service.commit('archive(web): x');
    await repo.service.writeFile('技术/y.md', 'untracked');
    await repo.service.restore(head);
    expect(await repo.service.currentHead()).toBe(head);
    await expect(fs.stat(path.join(repo.dir, '技术'))).rejects.toBeDefined();
  });

  afterAll(async () => {
    delete process.env['LANGVIS_DOCUMENT_REPO_DIR'];
    delete process.env['LANGVIS_DOCUMENT_REPO_BRANCH'];
  });
});

describe('KnowledgeRepoService —— 同源反查与分类树', () => {
  it('findFilesBySourceId 命中同源文件、跳过 .git 与非 md；listCategories 只到三层', async () => {
    const repo = await makeRepo();
    await repo.service.writeFile(
      '技术/前端/a.md',
      '---\ntitle: A\nsourceId: https://x/a\n---\nbody',
    );
    await repo.service.writeFile(
      '技术/前端/性能/b.md',
      '---\nsourceId: https://x/b\n---\n',
    );
    await repo.service.writeFile(
      '技术/前端/性能/深/c.md',
      '---\nsourceId: https://x/c\n---\n',
    );
    await repo.service.writeFile('技术/前端/notes.txt', 'x');
    expect(await repo.service.findFilesBySourceId('https://x/a')).toEqual([
      '技术/前端/a.md',
    ]);
    expect(await repo.service.findFilesBySourceId('https://x/none')).toEqual(
      [],
    );
    expect(await repo.service.listCategories()).toEqual([
      '技术',
      '技术/前端',
      '技术/前端/性能',
    ]);
    expect(await repo.service.listFileNames(['技术', '前端'])).toEqual([
      'a.md',
    ]);
    await fs.rm(path.dirname(repo.dir), { recursive: true, force: true });
  });
});
