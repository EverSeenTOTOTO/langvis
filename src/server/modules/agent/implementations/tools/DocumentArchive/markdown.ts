import { createHash } from 'node:crypto';
import matter, { type GrayMatterOption } from 'gray-matter';
import {
  KnowledgeRepoError,
  type KnowledgeRepoFailure,
} from '@/server/infrastructure/knowledge-repo/knowledge-repo.port';

export type { KnowledgeRepoFailure };

/** 分类最多三层（spec §4.3）。 */
const MAX_CATEGORY_DEPTH = 3;
/** 文件名主干上限。 */
const MAX_FILE_STEM_LENGTH = 80;
const SEGMENT_FORBIDDEN = /[\\/:*?"<>|]/;
const SLUG_STRIP = /[^\p{Script=Han}\p{L}\p{N}\s\-_]/gu;
const WHITESPACE_RUN = /\s+/g;

const hasControlChar = (text: string) =>
  [...text].some(ch => ch.charCodeAt(0) < 0x20);

// 分类路径归一化：接受「技术/前端」或「技术 / 前端」，返回段数组。 拒绝绝对路径、`..`、空段、非法字符与超过三层的路径——路径在写之前就必须干净。
export function normalizeCategoryPath(input: string): string[] {
  const segments = input
    .split('/')
    .map(s => s.trim())
    .filter(Boolean);
  if (segments.length === 0) {
    throw new KnowledgeRepoError('invalid_category', '分类路径为空');
  }
  if (segments.length > MAX_CATEGORY_DEPTH) {
    throw new KnowledgeRepoError(
      'invalid_category',
      `分类最多 ${MAX_CATEGORY_DEPTH} 层，收到 ${segments.length} 层：${input}`,
    );
  }
  for (const segment of segments) {
    if (segment === '.' || segment === '..') {
      throw new KnowledgeRepoError(
        'invalid_category',
        `分类路径含相对段：${input}`,
      );
    }
    if (SEGMENT_FORBIDDEN.test(segment) || hasControlChar(segment)) {
      throw new KnowledgeRepoError(
        'invalid_category',
        `分类名含非法字符（斜杠、控制字符、\\ : * ? " < > |）：${segment}`,
      );
    }
  }
  return segments;
}

/** 标题 → 文件名主干：去掉标点与符号，保留中文/字母/数字/空白/-_，空白折叠，限长。 */
export function slugifyTitle(title: string): string {
  const slug = title
    .replace(SLUG_STRIP, '')
    .replace(WHITESPACE_RUN, ' ')
    .trim()
    .slice(0, MAX_FILE_STEM_LENGTH)
    .trim();
  return slug || 'untitled';
}

/** 同分类内重名时追加来源标识的短哈希：文件名可读，且「同一来源只有一个文件」成立。 */
export function fileNameFor(
  title: string,
  sourceId: string,
  existing: readonly string[],
): string {
  const stem = slugifyTitle(title);
  const candidate = `${stem}.md`;
  if (!existing.includes(candidate)) return candidate;
  const hash = createHash('sha1').update(sourceId).digest('hex').slice(0, 6);
  return `${stem}-${hash}.md`;
}

// lineWidth: -1 关掉 js-yaml 折叠：长 URL 否则被写成 >- 块标量，技能里的 rg '^sourceId: …' 反查就搜不到。
// gray-matter 的选项类型没声明 dump 选项，但会原样透传给 yaml 引擎，所以这里收窄一次类型。
const YAML_DUMP_OPTIONS = { lineWidth: -1 } as unknown as GrayMatterOption<
  string,
  never
>;

export interface ArchiveFrontmatter {
  title: string;
  sourceType: 'web' | 'email' | 'text';
  sourceId: string;
  sourceUrl?: string;
  originalTime?: string;
  archivedAt: string;
  sender?: string;
  attachments?: string[];
  alsoBelongs?: string[];
}

/** frontmatter + 正文 → markdown。字段固定，空值不写（spec §4.3 的字段表）。 */
export function buildMarkdown(
  frontmatter: ArchiveFrontmatter,
  body: string,
): string {
  const data = Object.fromEntries(
    Object.entries(frontmatter).filter(
      ([, value]) =>
        value !== undefined &&
        value !== '' &&
        !(Array.isArray(value) && value.length === 0),
    ),
  );
  return matter.stringify(body.trim(), data, YAML_DUMP_OPTIONS);
}
