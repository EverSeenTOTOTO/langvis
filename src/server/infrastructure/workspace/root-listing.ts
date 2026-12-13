import { promises as fs } from 'fs';
import type { Dirent } from 'fs';

// 工作区根目录一览（会话环境用）。只列根这一层：够模型判断项目类型与源码位置，再往下由它按需 ls/rg。
// 依赖、构建产物与 langvis 自己的状态目录（.langvis）不列——递归快照既贵，又随文件增删立刻过时。
const MAX_ENTRIES = 80;
const HIDDEN_DIRS = new Set([
  'node_modules',
  '.git',
  '.langvis',
  'dist',
  'build',
  'out',
  'coverage',
  '__pycache__',
  '.cache',
  '.venv',
]);

/** 根目录条目（目录带 `/`），按名排序；不可读时给一行说明，不抛。 */
export async function renderRootListing(rootPath: string): Promise<string> {
  let entries: Dirent[];
  try {
    entries = await fs.readdir(rootPath, { withFileTypes: true });
  } catch {
    return 'Workspace root: unreadable';
  }
  const names = entries
    .filter(entry => !(entry.isDirectory() && HIDDEN_DIRS.has(entry.name)))
    .map(entry => (entry.isDirectory() ? `${entry.name}/` : entry.name))
    .sort((a, b) => a.localeCompare(b));
  const shown = names.slice(0, MAX_ENTRIES);
  const more = names.length - shown.length;
  return [
    `Workspace root (${names.length} entries; dependencies and build output hidden):`,
    ...shown,
    ...(more > 0 ? [`… ${more} more`] : []),
  ].join('\n');
}
