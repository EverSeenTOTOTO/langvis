// 知识库仓库能力契约：唯一会动 git 的地方。消费方（归档工具）只依赖此文件（端口 + 错误类别）。
import { ExceptionBase } from '@/server/shared/exceptions/exception.base';

/** 归档失败的类别：工具错误信息里带它，模型据此决定重试还是报告用户。 */
export type KnowledgeRepoFailure =
  | 'repo_unavailable'
  | 'repo_unreachable'
  | 'repo_dirty'
  | 'rebase_conflict'
  | 'archive_busy'
  | 'invalid_category'
  | 'no_content';

export class KnowledgeRepoError extends ExceptionBase {
  readonly code = 'KNOWLEDGE_REPO_ERROR';
  constructor(
    readonly category: KnowledgeRepoFailure,
    message: string,
  ) {
    super(`[${category}] ${message}`);
  }
}

export const failureOf = (error: unknown): KnowledgeRepoFailure | undefined =>
  error instanceof KnowledgeRepoError ? error.category : undefined;

/** 仓库里一个 markdown 文件的定位：相对仓库根的路径，分类目录 + 文件名。 */
export interface KnowledgeRepoPort {
  /** 仓库目录的绝对路径（bash 与静态挂载用同一个）。 */
  readonly rootDir: string;
  /** 就绪检查：目录存在、有 .git、有远端 origin、当前分支正确——任一条不满足即 repo_unavailable。 */
  assertReady(): Promise<void>;
  /** 工作区必须干净：有未提交改动即 repo_dirty。 */
  assertClean(): Promise<void>;
  /** 当前 HEAD（归档前记下，失败时复位用）。 */
  currentHead(): Promise<string>;
  /** git pull --rebase：失败或冲突即复位并抛 repo_unreachable / rebase_conflict。 */
  pull(): Promise<void>;
  /** 分类目录是否已存在（不含文件）。 */
  categoryExists(segments: readonly string[]): Promise<boolean>;
  /** 列出全部分类路径（最多三层），按名称排序——给模型选分类用。 */
  listCategories(): Promise<string[]>;
  /** 按 frontmatter 的 sourceId 反查同源文件（相对路径）。 */
  findFilesBySourceId(sourceId: string): Promise<string[]>;
  /** 某分类下已有的文件名（同分类内重名判定用）。 */
  listFileNames(segments: readonly string[]): Promise<string[]>;
  writeFile(relativePath: string, content: string): Promise<void>;
  removeFile(relativePath: string): Promise<void>;
  /** 提交本次改动，返回短 hash。 */
  commit(message: string): Promise<string>;
  /** 推送；失败由调用方复位。 */
  push(): Promise<void>;
  /** 复位到给定 HEAD：撤掉本地提交、丢弃工作区改动、清掉未跟踪文件。 */
  restore(head: string): Promise<void>;
  /** 失败类别——调用方据此决定重试还是报告用户。 */
  readonly failureOf: (error: unknown) => KnowledgeRepoFailure | undefined;
  /** 归档互斥：同一时刻只有一个归档动 git；拿不到立即抛 archive_busy，不等待。返回释放用的 token。 */
  acquireLock(): Promise<string>;
  releaseLock(token: string): Promise<void>;
}

export const KNOWLEDGE_REPO_PORT = Symbol('KNOWLEDGE_REPO_PORT');
