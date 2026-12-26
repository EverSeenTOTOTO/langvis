import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { createTool } from '@/server/modules/agent/application/tools/register-tool';
import DocumentArchiveTool from '@/server/modules/agent/implementations/tools/DocumentArchive';
import {
  config,
  type DocumentArchiveOutput,
} from '@/server/modules/agent/implementations/tools/DocumentArchive/config';
import type { Tool } from '@/server/modules/agent/domain/model/tool.base';
import {
  KnowledgeRepoError,
  type KnowledgeRepoPort,
} from '@/server/infrastructure/knowledge-repo/knowledge-repo.port';
import type { ImageAssetsPort } from '@/server/infrastructure/blob-store/image-assets.port';

const fakeRepo = (overrides: Partial<KnowledgeRepoPort> = {}) => {
  const head = 'abc123';
  const repo = {
    rootDir: '/kb',
    assertReady: vi.fn(async () => undefined),
    assertClean: vi.fn(async () => undefined),
    currentHead: vi.fn(async () => head),
    pull: vi.fn(async () => undefined),
    categoryExists: vi.fn(async () => true),
    listCategories: vi.fn(async () => ['技术', '技术/前端']),
    findFilesBySourceId: vi.fn(async () => [] as string[]),
    listFileNames: vi.fn(async () => [] as string[]),
    writeFile: vi.fn(async () => undefined),
    removeFile: vi.fn(async () => undefined),
    commit: vi.fn(async () => 'f00d'),
    push: vi.fn(async () => undefined),
    restore: vi.fn(async () => undefined),
    acquireLock: vi.fn(async () => 'token'),
    releaseLock: vi.fn(async () => undefined),
    failureOf: (e: unknown) =>
      e instanceof KnowledgeRepoError ? e.category : undefined,
    ...overrides,
  };
  const spies = repo as unknown as Record<string, Mock>;
  return { repo: repo as unknown as KnowledgeRepoPort, spies, head };
};

const makeTool = (repo: KnowledgeRepoPort) =>
  createTool(
    new DocumentArchiveTool(
      repo,
      { storeImage: async () => null },
      {
        readFile: async (name: string) =>
          name === 'offloaded.md'
            ? { content: 'offloaded body', size: 13 }
            : null,
      } as never,
      {
        ensureApproved: async function* () {},
      } as never,
    ),
    config,
  ) as unknown as Tool<DocumentArchiveOutput>;

const makeToolWith = (
  repo: KnowledgeRepoPort,
  storeImage: ImageAssetsPort['storeImage'],
) =>
  createTool(
    new DocumentArchiveTool(
      repo,
      { storeImage },
      {} as never,
      {
        ensureApproved: async function* () {},
      } as never,
    ),
    config,
  ) as unknown as Tool<DocumentArchiveOutput>;

const input = {
  title: 'React 19 的 useOptimistic',
  content: '正文全文',
  sourceType: 'web' as const,
  sourceId: 'https://example.com/react-19',
  sourceUrl: 'https://example.com/react-19',
  category: '技术/前端',
};

const run = async (
  tool: Tool<DocumentArchiveOutput>,
  data: Record<string, unknown>,
) => {
  const gen = tool.call({
    input: data,
    workDir: '/tmp/work',
    signal: new AbortController().signal,
  } as never);
  let step = await gen.next();
  while (!step.done) step = await gen.next();
  return step.value;
};

const category = (error: unknown) =>
  error instanceof KnowledgeRepoError ? error.category : undefined;

describe('document_archive —— 一次归档全有或全无', () => {
  let repo: KnowledgeRepoPort;
  let spies: Record<string, Mock>;
  beforeEach(() => {
    ({ repo, spies } = fakeRepo());
  });

  it('取锁 → 就绪 → 干净 → 拉取 → 写 → 提交 → 推送 → 放锁，返回路径与提交', async () => {
    const out = await run(makeTool(repo), input);
    expect(out).toEqual({
      path: '技术/前端/React 19 的 useOptimistic.md',
      commit: 'f00d',
      categoryTree: ['技术', '技术/前端'],
      images: { saved: 0, failed: [] },
    });
    expect(spies.push).toHaveBeenCalledTimes(1);
    expect(spies.releaseLock).toHaveBeenCalledWith('token');
    expect(spies.restore).not.toHaveBeenCalled();
    // YAML 会给含冒号的值加引号：只认键与值里的来源
    expect(spies.writeFile.mock.calls[0][1]).toMatch(
      /sourceId: .*example\.com\/react-19/,
    );
  });

  it('大内容走 rawFile：工具自己读文件，不把全文读回上下文', async () => {
    const out = await run(makeTool(repo), {
      ...input,
      content: undefined,
      rawFile: 'offloaded.md',
    });
    expect(out.path).toContain('.md');
    expect(spies.writeFile.mock.calls[0][1]).toContain('offloaded body');
  });

  it('content 与 rawFile 都空 → no_content，且不取锁', async () => {
    const tool = makeTool(repo);
    await expect(run(tool, { ...input, content: '' })).rejects.toMatchObject({
      category: 'no_content',
    });
    expect(spies.acquireLock).not.toHaveBeenCalled();
  });

  it('分类不存在又没给理由 → invalid_category，错误里带分类树，不写文件', async () => {
    ({ repo, spies } = fakeRepo({ categoryExists: vi.fn(async () => false) }));
    const error = await run(makeTool(repo), {
      ...input,
      category: '新分类',
    }).catch(e => e);
    expect(category(error)).toBe('invalid_category');
    expect((error as Error).message).toContain('技术/前端');
    expect(spies.writeFile).not.toHaveBeenCalled();
    expect(spies.releaseLock).toHaveBeenCalledWith('token');
  });

  it('同源再归档且标题变了：新路径写入、旧文件在同一次提交里删掉', async () => {
    ({ repo, spies } = fakeRepo({
      findFilesBySourceId: vi.fn(async () => ['技术/前端/旧标题.md']),
    }));
    const out = await run(makeTool(repo), input);
    expect(out.path).toBe('技术/前端/React 19 的 useOptimistic.md');
    expect(spies.removeFile).toHaveBeenCalledWith('技术/前端/旧标题.md');
    expect(spies.commit).toHaveBeenCalledTimes(1);
  });

  it('推送失败 → 复位到归档前并抛 repo_unreachable，锁照常释放', async () => {
    ({ repo, spies } = fakeRepo({
      push: vi.fn(async () => {
        throw new KnowledgeRepoError('repo_unreachable', '网络断了');
      }),
    }));
    const error = await run(makeTool(repo), input).catch(e => e);
    expect(category(error)).toBe('repo_unreachable');
    expect(spies.restore).toHaveBeenCalledWith('abc123');
    expect(spies.releaseLock).toHaveBeenCalledWith('token');
  });

  it('工作区不干净 → repo_dirty，中止且不写', async () => {
    ({ repo, spies } = fakeRepo({
      assertClean: vi.fn(async () => {
        throw new KnowledgeRepoError('repo_dirty', '有未提交改动');
      }),
    }));
    const error = await run(makeTool(repo), input).catch(e => e);
    expect(category(error)).toBe('repo_dirty');
    expect(spies.writeFile).not.toHaveBeenCalled();
    expect(spies.releaseLock).toHaveBeenCalledWith('token');
  });

  it('网页归档：远端图片换成站内路径；下载失败与 data: 内联保留原样', async () => {
    const tool = makeToolWith(repo, async (url: string) =>
      url.includes('dead')
        ? null
        : { path: `/kb/assets/${url.length}.webp`, bytes: 1000 },
    );
    const out = await run(tool, {
      ...input,
      content:
        '开头 ![a](https://img.example.com/a.png) 中间 ![b](https://img.example.com/dead.png "t") 结尾 ![c](data:image/png;base64,xx)',
    });
    expect(out.images).toEqual({
      saved: 1,
      failed: ['https://img.example.com/dead.png'],
    });
    const written = String(spies.writeFile.mock.calls[0][1]);
    expect(written).toContain('![](/kb/assets/29.webp)');
    expect(written).toContain('![b](https://img.example.com/dead.png "t")');
    expect(written).toContain('![c](data:image/png;base64,xx)');
  });

  it('邮件归档：不下载图片，正文原样', async () => {
    const storeImage = vi.fn(async () => ({
      path: '/kb/assets/x.webp',
      bytes: 1,
    }));
    const out = await run(makeToolWith(repo, storeImage), {
      ...input,
      sourceType: 'email',
      content: '刊头 ![logo](https://cdn.example.com/logo.png)',
    });
    expect(storeImage).not.toHaveBeenCalled();
    expect(out.images).toEqual({ saved: 0, failed: [] });
    expect(String(spies.writeFile.mock.calls[0][1])).toContain(
      'https://cdn.example.com/logo.png',
    );
  });

  it('拿不到锁 → archive_busy，仓库一步都不碰', async () => {
    ({ repo, spies } = fakeRepo({
      acquireLock: vi.fn(async () => {
        throw new KnowledgeRepoError('archive_busy', '占用中');
      }),
    }));
    const error = await run(makeTool(repo), input).catch(e => e);
    expect(category(error)).toBe('archive_busy');
    expect(spies.assertReady).not.toHaveBeenCalled();
  });
});
