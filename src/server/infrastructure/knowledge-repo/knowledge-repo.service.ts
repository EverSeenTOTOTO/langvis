import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import nodePath from 'node:path';
import { promisify } from 'node:util';
import { Injectable } from '@nestjs/common';
import Logger from '@/server/utils/logger';
import { ArchiveLock } from './archive-lock';
import {
  KnowledgeRepoError,
  failureOf,
  type KnowledgeRepoFailure,
  type KnowledgeRepoPort,
} from './knowledge-repo.port';
import {
  MAX_CATEGORY_DEPTH,
  flattenCategories,
  readSourceId,
} from './knowledge-repo.util';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 30_000;
/** 只读文件开头这么多字节来解析 frontmatter。 */
const HEAD_BYTES = 4096;
const DEFAULT_BRANCH = 'main';
/** git 失败时把 stdout 与 stderr 并起来看：冲突提示与网络/凭据错误各在一侧。 */
const gitErrorDetail = (error: unknown): string => {
  const e = error as { stdout?: string; stderr?: string; message?: string };
  return `${e.stdout ?? ''}${e.stderr ?? ''}${e.message ?? ''}`;
};

/** 仓库目录：环境变量给绝对路径，缺省落在服务端 cwd 的同级（与 langvis-cli 同一个约定）。 */
export const resolveKnowledgeRepoDir = (): string =>
  process.env['LANGVIS_DOCUMENT_REPO_DIR'] ??
  nodePath.resolve(process.cwd(), '../langvis-knowledge');

// 知识库仓库目录（运维克隆好的工作副本）：就绪检查、同步、提交、复位。 每条 git 命令直接起子进程（参数数组、不经 shell、禁交互），排障时用户可以照着敲一遍。
@Injectable()
export class KnowledgeRepoService implements KnowledgeRepoPort {
  private readonly logger = Logger.child({ source: 'KnowledgeRepo' });
  readonly rootDir = resolveKnowledgeRepoDir();
  private readonly branch =
    process.env['LANGVIS_DOCUMENT_REPO_BRANCH'] ?? DEFAULT_BRANCH;

  constructor(private readonly lock: ArchiveLock) {
    // bash 与技能经同名变量找到仓库目录：未配置时把缺省值写回环境，两边口径一致
    process.env['LANGVIS_DOCUMENT_REPO_DIR'] = this.rootDir;
  }

  acquireLock(): Promise<string> {
    return this.lock.acquire();
  }

  releaseLock(token: string): Promise<void> {
    return this.lock.release(token);
  }

  readonly failureOf = (error: unknown): KnowledgeRepoFailure | undefined =>
    failureOf(error);

  private async git(args: readonly string[]): Promise<string> {
    const started = Date.now();
    try {
      const { stdout, stderr } = await execFileAsync('git', [...args], {
        cwd: this.rootDir,
        timeout: GIT_TIMEOUT_MS,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
        maxBuffer: 16 * 1024 * 1024,
      });
      this.logger.debug(`git ${args.join(' ')} ${Date.now() - started}ms`);
      return `${stdout}${stderr}`;
    } catch (error) {
      // 失败详情合并 stdout 与 stderr：rebase 的冲突提示在 stdout，认证/网络错误在 stderr
      const detail = gitErrorDetail(error);
      this.logger.warn(`git ${args.join(' ')} failed: ${detail.slice(-500)}`);
      throw error;
    }
  }

  /** 目录在、是仓库、有远端、分支对——只为 fail fast；异常仓库的恢复不在服务端做。 */
  async assertReady(): Promise<void> {
    const stat = await fs.stat(this.rootDir).catch(() => null);
    if (!stat?.isDirectory()) {
      throw new KnowledgeRepoError(
        'repo_unavailable',
        `知识库目录不存在：${this.rootDir}`,
      );
    }
    const hasGit = await fs
      .stat(nodePath.join(this.rootDir, '.git'))
      .catch(() => null);
    if (!hasGit) {
      throw new KnowledgeRepoError(
        'repo_unavailable',
        `知识库目录不是 git 仓库（缺 .git）：${this.rootDir}`,
      );
    }
    let remote: string;
    let current: string;
    try {
      remote = (await this.git(['remote', 'get-url', 'origin'])).trim();
      current = (await this.git(['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
    } catch (error) {
      throw new KnowledgeRepoError(
        'repo_unavailable',
        `知识库仓库没有远端 origin 或当前分支不可读：${(error as Error).message}`,
      );
    }
    if (current !== this.branch) {
      throw new KnowledgeRepoError(
        'repo_unavailable',
        `知识库当前分支是 ${current}，配置要求 ${this.branch}`,
      );
    }
    this.logger.info(`Knowledge repo ready at ${this.rootDir} (${remote})`);
  }

  async assertClean(): Promise<void> {
    const status = await this.git(['status', '--porcelain']);
    if (status.trim()) {
      throw new KnowledgeRepoError(
        'repo_dirty',
        `知识库工作区有未提交改动，请先处理：\n${status.trim().split('\n').slice(0, 10).join('\n')}`,
      );
    }
  }

  async currentHead(): Promise<string> {
    return (await this.git(['rev-parse', 'HEAD'])).trim();
  }

  async pull(): Promise<void> {
    try {
      await this.git(['pull', '--rebase']);
    } catch (error) {
      const message = gitErrorDetail(error);
      await this.git(['rebase', '--abort']).catch(() => undefined);
      if (/CONFLICT|could not apply|Needs merge/i.test(message)) {
        throw new KnowledgeRepoError(
          'rebase_conflict',
          '拉取远端时与本地提交冲突，已复位；请在仓库里解决冲突后再归档',
        );
      }
      throw new KnowledgeRepoError(
        'repo_unreachable',
        `拉取远端失败（网络或凭据）：${message.slice(-300)}`,
      );
    }
  }

  async categoryExists(segments: readonly string[]): Promise<boolean> {
    if (segments.length === 0) return true;
    const stat = await fs
      .stat(this.resolve(segments.join('/')))
      .catch(() => null);
    return stat?.isDirectory() ?? false;
  }

  async listCategories(): Promise<string[]> {
    const dirs: string[] = [];
    const walk = async (relative: string, depth: number): Promise<void> => {
      if (depth >= MAX_CATEGORY_DEPTH) return;
      const entries = await fs
        .readdir(this.resolve(relative), { withFileTypes: true })
        .catch(() => []);
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const child = relative ? `${relative}/${entry.name}` : entry.name;
        dirs.push(child);
        await walk(child, depth + 1);
      }
    };
    await walk('', 0);
    return flattenCategories(dirs);
  }

  async listFileNames(segments: readonly string[]): Promise<string[]> {
    const entries = await fs
      .readdir(this.resolve(segments.join('/')), { withFileTypes: true })
      .catch(() => []);
    return entries
      .filter(e => e.isFile() && e.name.endsWith('.md'))
      .map(e => e.name);
  }

  /** 同源反查：只读每个文件开头的 frontmatter，上千个文件也在百毫秒级。 */
  async findFilesBySourceId(sourceId: string): Promise<string[]> {
    const hits: string[] = [];
    const walk = async (relative: string): Promise<void> => {
      const entries = await fs
        .readdir(this.resolve(relative || '.'), { withFileTypes: true })
        .catch(() => []);
      for (const entry of entries) {
        if (entry.name.startsWith('.')) continue;
        const child = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          await walk(child);
          continue;
        }
        if (!entry.name.endsWith('.md')) continue;
        const head = await this.readHead(child);
        if (head !== undefined && readSourceId(head) === sourceId) {
          hits.push(child);
        }
      }
    };
    await walk('');
    return hits;
  }

  private async readHead(relativePath: string): Promise<string | undefined> {
    const handle = await fs
      .open(this.resolve(relativePath), 'r')
      .catch(() => null);
    if (!handle) return undefined;
    try {
      const buffer = Buffer.alloc(HEAD_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return buffer.subarray(0, bytesRead).toString('utf8');
    } finally {
      await handle.close();
    }
  }

  async writeFile(relativePath: string, content: string): Promise<void> {
    const target = this.resolve(relativePath);
    await fs.mkdir(nodePath.dirname(target), { recursive: true });
    await fs.writeFile(target, content, 'utf8');
  }

  async removeFile(relativePath: string): Promise<void> {
    await fs.rm(this.resolve(relativePath), { force: true });
  }

  async commit(message: string): Promise<string> {
    await this.git(['add', '-A', '--', '.']);
    await this.git(['commit', '-m', message]);
    return (await this.git(['rev-parse', '--short', 'HEAD'])).trim();
  }

  async push(): Promise<void> {
    try {
      await this.git(['push', 'origin', this.branch]);
    } catch (error) {
      throw new KnowledgeRepoError(
        'repo_unreachable',
        `推送到远端失败（网络或凭据）：${gitErrorDetail(error).slice(-300)}`,
      );
    }
  }

  async restore(head: string): Promise<void> {
    await this.git(['reset', '--hard', head]).catch(error =>
      this.logger.error(`reset failed: ${(error as Error).message}`),
    );
    await this.git(['clean', '-fd']).catch(error =>
      this.logger.error(`clean failed: ${(error as Error).message}`),
    );
  }

  /** 相对路径 → 绝对路径，并断言仍在仓库根之下（越界即拒绝，不靠字符串前缀）。 */
  private resolve(relativePath: string): string {
    const absolute = nodePath.resolve(this.rootDir, relativePath);
    const root = nodePath.resolve(this.rootDir);
    if (absolute !== root && !absolute.startsWith(root + nodePath.sep)) {
      throw new KnowledgeRepoError(
        'invalid_category',
        `路径越出仓库根：${relativePath}`,
      );
    }
    return absolute;
  }
}
