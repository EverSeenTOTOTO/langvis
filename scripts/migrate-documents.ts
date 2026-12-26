// 存量迁移（该变更 tech.md §11 第 3 步）：旧库 documents 表 → 知识库仓库的 markdown 文件，一次提交。
// 用法：sql.mjs --json 导出 documents 表，再 tsx scripts/migrate-documents.ts <dump.json>；archivedAt 保留原值。
import { promises as fs } from 'node:fs';
import { htmlToMarkdown } from '@/server/utils/htmlToMarkdown';
import { KnowledgeRepoService } from '@/server/infrastructure/knowledge-repo/knowledge-repo.service';
import type { KnowledgeRepoPort } from '@/server/infrastructure/knowledge-repo/knowledge-repo.port';
import {
  buildMarkdown,
  fileNameFor,
} from '@/server/modules/agent/implementations/tools/DocumentArchive/markdown';
import matter from 'gray-matter';

interface LegacyDocument {
  id: string;
  title: string;
  category: string;
  sourceUrl: string | null;
  sourceType: string | null;
  rawContent: string;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

/** 旧枚举 → 新分类路径；没列到的一律进「其他」。 */
const CATEGORY_MAP: Record<string, string> = {
  tech_blog: '技术/博客',
  social_media: '社交媒体',
  paper: '论文',
  documentation: '文档',
  news: '新闻',
  other: '其他',
};

const toIso = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const time = Date.parse(value);
  return Number.isNaN(time) ? undefined : new Date(time).toISOString();
};

const main = async () => {
  const dumpPath = process.argv[2];
  if (!dumpPath)
    throw new Error(
      '用法：tsx scripts/migrate-documents.ts <documents-dump.json>',
    );
  const rows = JSON.parse(
    await fs.readFile(dumpPath, 'utf8'),
  ) as LegacyDocument[];

  // 迁移是单进程串行，不经 Redis 锁
  const noLock = {
    acquire: async () => 'migrate',
    release: async () => undefined,
  };
  const repo: KnowledgeRepoPort = new KnowledgeRepoService(noLock as never);

  await repo.assertReady();
  await repo.assertClean();
  await repo.pull();
  const head = await repo.currentHead();

  const written: string[] = [];
  const skipped: Array<{ title: string; reason: string }> = [];
  try {
    for (const row of rows) {
      const sourceType =
        row.sourceType === 'email'
          ? 'email'
          : row.sourceType === 'text'
            ? 'text'
            : 'web';
      const category = CATEGORY_MAP[row.category] ?? CATEGORY_MAP['other']!;
      const segments = category.split('/');
      // 旧库的 sourceUrl 可能是空串（邮件那行就是）：空串不能当标识，回落到旧 id
      const sourceUrl = row.sourceUrl?.trim() || undefined;
      const sourceId = sourceUrl ?? row.id;
      // 按 sourceType 判断，不按内容探测：网页正文本就是 markdown（其中 85/151 篇内嵌 HTML 片段，
      // 整篇过 turndown 会把 markdown 语法当文本毁掉）；旧库的邮件正文是清洗后的 HTML，要转
      const raw = matter(row.rawContent).content.trim();
      const body = sourceType === 'email' ? await htmlToMarkdown(raw) : raw;
      if (!body) {
        skipped.push({ title: row.title, reason: '正文为空' });
        continue;
      }
      // 可重复运行：同源文件已在仓库里就写回同一路径，不因重名派生加后缀
      const [sameSource] = await repo.findFilesBySourceId(sourceId);
      const existing = (await repo.listFileNames(segments)).filter(
        name => sameSource !== `${category}/${name}`,
      );
      const fileName = sameSource
        ? sameSource.slice(category.length + 1)
        : fileNameFor(row.title, sourceId, existing);
      const relativePath = `${category}/${fileName}`;
      // 旧库同一 URL 可能存了两条（标题不同）：新规则是同源只有一个文件，多余的在同一次提交里删掉
      for (const stale of await repo.findFilesBySourceId(sourceId)) {
        if (stale !== relativePath) await repo.removeFile(stale);
      }
      await repo.writeFile(
        relativePath,
        buildMarkdown(
          {
            title: row.title,
            sourceType,
            sourceId,
            sourceUrl,
            originalTime: toIso(row.metadata?.['date']),
            archivedAt: new Date(row.createdAt).toISOString(),
            sender:
              typeof row.metadata?.['byline'] === 'string'
                ? row.metadata!['byline']
                : undefined,
          },
          body,
        ),
      );
      written.push(relativePath);
    }
    const commit = await repo.commit(
      `migrate: ${written.length} documents from the pgvector knowledge base\n\nsource: langvis documents table (${rows.length} rows)`,
    );
    await repo.push();
    console.log(
      `committed ${written.length} files @${commit}; skipped ${skipped.length}`,
    );
    for (const item of skipped)
      console.log(`  skipped: ${item.title} — ${item.reason}`);
  } catch (error) {
    await repo.restore(head);
    throw error;
  }
};

main().catch(error => {
  console.error(error);
  process.exit(1);
});
