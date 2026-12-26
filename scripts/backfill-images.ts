// 存量回填：仓库里已归档的网页正文还指着远端图片——下载、转 WebP、存对象存储、改链接，一次提交。只处理 sourceType=web。
// 用法：LANGVIS_DOCUMENT_REPO_DIR=<目录> pnpm exec tsx scripts/backfill-images.ts [--dry-run]；失败保留原链接。
import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import matter from 'gray-matter';
import '@/server/load-env';
import { BlobStoreService } from '@/server/infrastructure/blob-store/blob-store.service';
import { ImageAssetsService } from '@/server/infrastructure/blob-store/image-assets.service';
import { KnowledgeRepoService } from '@/server/infrastructure/knowledge-repo/knowledge-repo.service';
import type { KnowledgeRepoPort } from '@/server/infrastructure/knowledge-repo/knowledge-repo.port';
import {
  extractImageRefs,
  localizeImages,
} from '@/server/modules/agent/implementations/tools/DocumentArchive/images';

/** 回填是批处理，没人等：慢源站（限速到 10 KB/s 上下）的图要一两分钟，超时就是永久留在远端。 */
const BATCH_TIMEOUT_MS = 200_000;

const noLock = {
  acquire: async () => 'backfill',
  release: async () => undefined,
};

const walk = async (root: string, relative = ''): Promise<string[]> => {
  const entries = await fs
    .readdir(nodePath.resolve(root, relative || '.'), { withFileTypes: true })
    .catch(() => []);
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const child = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...(await walk(root, child)));
    else if (entry.name.endsWith('.md') && child !== 'README.md')
      files.push(child);
  }
  return files;
};

const main = async () => {
  const dryRun = process.argv.includes('--dry-run');
  const blob = new BlobStoreService();
  if (!blob.configured)
    throw new Error('LANGVIS_OSS_* 未配置，回填需要对象存储');
  await blob.onModuleInit();
  const assets = new ImageAssetsService(blob);
  const repo: KnowledgeRepoPort = new KnowledgeRepoService(noLock as never);
  const root = repo.rootDir;

  let scanned = 0;
  let touched = 0;
  const failedAll: string[] = [];
  const pending: Array<{ path: string; next: string }> = [];
  for (const relative of await walk(root)) {
    const raw = await fs.readFile(nodePath.resolve(root, relative), 'utf8');
    const parsed = matter(raw);
    if (parsed.data?.['sourceType'] !== 'web') continue;
    scanned += 1;
    const before = parsed.content.trim();
    if (extractImageRefs(before).length === 0) continue;
    const result = await localizeImages({
      body: before,
      store: url => assets.storeImage(url, undefined, BATCH_TIMEOUT_MS),
    });
    failedAll.push(...result.failed);
    if (result.saved.length === 0) continue;
    touched += 1;
    pending.push({
      path: relative,
      next: matter.stringify(result.body, parsed.data, {
        lineWidth: -1,
      } as never),
    });
    console.log(
      `${relative}: ${result.saved.length} saved, ${result.failed.length} failed`,
    );
  }

  console.log(
    `scanned ${scanned} web docs; ${touched} to rewrite; ${failedAll.length} images failed`,
  );
  for (const url of failedAll.slice(0, 40)) console.log(`  failed: ${url}`);
  if (dryRun || pending.length === 0) return;

  await repo.assertReady();
  await repo.assertClean();
  await repo.pull();
  const head = await repo.currentHead();
  try {
    for (const item of pending) await repo.writeFile(item.path, item.next);
    const commit = await repo.commit(
      `backfill: localize ${touched} documents' images\n\n${failedAll.length} images kept remote (download failed)`,
    );
    await repo.push();
    console.log(`committed @${commit}`);
  } catch (error) {
    await repo.restore(head);
    throw error;
  }
};

main().catch(error => {
  console.error(error);
  process.exit(1);
});
