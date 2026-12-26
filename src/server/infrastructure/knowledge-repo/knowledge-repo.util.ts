import matter from 'gray-matter';

/** 分类最多三层（spec §4.3）。 */
export const MAX_CATEGORY_DEPTH = 3;

/** 只读文件开头的 frontmatter，不把整篇正文读进内存。 */
export function readSourceId(markdown: string): string | undefined {
  const parsed = matter(markdown);
  const sourceId = parsed.data?.['sourceId'];
  return typeof sourceId === 'string' ? sourceId : undefined;
}

/** 分类树拍平成路径列表（含中间层），供模型一眼看全。 */
export function flattenCategories(
  dirs: readonly string[],
  maxDepth = MAX_CATEGORY_DEPTH,
): string[] {
  return dirs
    .filter(p => p.split('/').length <= maxDepth)
    .sort((a, b) => a.localeCompare(b, 'zh-CN'));
}
