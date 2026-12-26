/** 单篇文档图片合计上限；超出的图片保留远端链接。 */
export const MAX_TOTAL_IMAGE_BYTES = 20 * 1024 * 1024;

const CONCURRENCY = 4;
// markdown 图片：![alt](url "title")，url 为 http(s)；data: 内联与已本地化的 /kb/ 链接不碰
const IMAGE_REF = /!\[([^\]]*)\]\(\s*(https?:\/\/[^\s)]+)(?:\s+"[^"]*")?\s*\)/g;

export interface StoredImage {
  path: string;
  bytes: number;
}

export interface LocalizeResult {
  body: string;
  saved: string[];
  failed: string[];
  /** 因整篇超出上限而保留远端链接的图片数。 */
  skipped: number;
}

export function extractImageRefs(markdown: string): string[] {
  const urls = new Set<string>();
  for (const match of markdown.matchAll(IMAGE_REF)) urls.add(match[2]!);
  return [...urls];
}

/** 把正文里的远端图片换成站内路径；resolve 返回 null 的保留原链接。 */
export function rewriteImageRefs(
  markdown: string,
  resolve: (url: string) => string | null,
): string {
  return markdown.replace(IMAGE_REF, (whole, _alt: string, url: string) => {
    const local = resolve(url);
    return local ? `![](${local})` : whole;
  });
}

/** 下载 → 存 → 改链接。单张失败不影响其他，也不影响归档本身。 */
export async function localizeImages(options: {
  body: string;
  store: (url: string) => Promise<StoredImage | null>;
  signal?: AbortSignal;
  concurrency?: number;
  maxTotalBytes?: number;
}): Promise<LocalizeResult> {
  const urls = extractImageRefs(options.body);
  const stored = new Map<string, StoredImage>();
  const failed: string[] = [];
  let skipped = 0;
  let total = 0;
  const limit = options.maxTotalBytes ?? MAX_TOTAL_IMAGE_BYTES;
  const workers = Array.from(
    { length: Math.min(options.concurrency ?? CONCURRENCY, urls.length) },
    async () => {
      while (urls.length) {
        const url = urls.shift()!;
        if (total >= limit) {
          skipped += 1;
          continue;
        }
        options.signal?.throwIfAborted();
        const result = await options.store(url);
        if (result) {
          stored.set(url, result);
          total += result.bytes;
        } else {
          failed.push(url);
        }
      }
    },
  );
  await Promise.all(workers);
  return {
    body: rewriteImageRefs(options.body, url => stored.get(url)?.path ?? null),
    saved: [...stored.keys()],
    failed,
    skipped,
  };
}
