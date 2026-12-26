import { Inject } from '@nestjs/common';
import { tool } from '@/server/modules/agent/application/tools/register-tool';
import { ToolIds } from '@/shared/constants';
import type { ToolConfig, ToolDigest } from '@/shared/types';
import type { Logger } from '@/server/utils/logger';
import type { ToolCallContext } from '@/server/modules/agent/domain/port/tool-call-context.port';
import type { RunEvent } from '@/shared/types/events';
import { Tool } from '@/server/modules/agent/domain/model/tool.base';
import {
  AUTHORIZATION_PORT,
  type AuthorizationPort,
} from '@/server/modules/agent/domain/port/authorization.port';
import {
  KNOWLEDGE_REPO_PORT,
  KnowledgeRepoError,
  type KnowledgeRepoPort,
} from '@/server/infrastructure/knowledge-repo/knowledge-repo.port';
import {
  IMAGE_ASSETS_PORT,
  type ImageAssetsPort,
} from '@/server/infrastructure/blob-store/image-assets.port';
import { localizeImages } from './images';
import {
  buildMarkdown,
  fileNameFor,
  normalizeCategoryPath,
  slugifyTitle,
} from './markdown';
import {
  WORKSPACE_PORT,
  type WorkspacePort,
} from '@/server/infrastructure/workspace/workspace.port';
import type { DocumentArchiveInput, DocumentArchiveOutput } from './config';
import { config } from './config';

// 归档：一份内容 → 知识库仓库里的一个 markdown 文件 → 一次提交 → 推送。 全有或全无：任何一步失败都复位到归档前，本地与远端都不留半截（spec §4.3、§5）。
@tool(ToolIds.DOCUMENT_ARCHIVE)
export default class DocumentArchiveTool extends Tool<DocumentArchiveOutput> {
  readonly id!: string;
  readonly config!: ToolConfig;
  protected readonly logger!: Logger;

  constructor(
    @Inject(KNOWLEDGE_REPO_PORT) private readonly repo: KnowledgeRepoPort,
    @Inject(IMAGE_ASSETS_PORT) private readonly imageAssets: ImageAssetsPort,
    @Inject(WORKSPACE_PORT) private readonly workspace: WorkspacePort,
    @Inject(AUTHORIZATION_PORT) private readonly auth: AuthorizationPort,
  ) {
    super();
  }

  digest(
    _input: Record<string, unknown>,
    output?: DocumentArchiveOutput,
  ): ToolDigest | undefined {
    return output ? { path: output.path, op: 'archive' } : undefined;
  }

  async *call(
    ctx: ToolCallContext,
  ): AsyncGenerator<RunEvent, DocumentArchiveOutput, void> {
    ctx.signal.throwIfAborted();
    const input = ctx.input as unknown as DocumentArchiveInput;

    // 入参与分类路径在取锁之前校验：不占锁就失败，错误信息直接回到模型
    const body = await this.readBody(input, ctx.workDir);
    const segments = normalizeCategoryPath(input.category);
    const alsoBelongs = (input.alsoBelongs ?? []).map(p =>
      normalizeCategoryPath(p).join('/'),
    );
    const categoryPath = segments.join('/');
    const previewPath = `${categoryPath}/${slugifyTitle(input.title)}.md`;

    // 归档的确认落在这里（spec §4.1）：审批提示带标题、分类与是否新建，default 档位弹出
    yield* this.auth.ensureApproved(ctx, 'edit-path', previewPath, {
      prompt: `### 归档到知识库\n**标题:** ${input.title}\n**分类:** \`${categoryPath}\`\n**来源:** ${input.sourceType} · ${input.sourceId}\n\n将写入 \`${previewPath}\` 并提交推送到远端仓库。`,
      formSchema: {
        type: 'object' as const,
        properties: {
          confirmed: { type: 'boolean' as const, title: '确认归档' },
        },
        required: ['confirmed'],
      },
    });

    const token = await this.repo.acquireLock();
    try {
      await this.repo.assertReady();
      await this.repo.assertClean();
      await this.repo.pull();
      const head = await this.repo.currentHead();
      try {
        // 图片在取锁之后落地：写对象存储也属于这次归档的副作用，失败时正文照归、图片保留远端链接
        const images =
          input.sourceType === 'web'
            ? await localizeImages({
                body,
                store: url => this.imageAssets.storeImage(url, ctx.signal),
              })
            : {
                body,
                saved: [] as string[],
                failed: [] as string[],
                skipped: 0,
              };
        const output = await this.archive(
          input,
          images.body,
          segments,
          alsoBelongs,
        );
        output.images = { saved: images.saved.length, failed: images.failed };
        try {
          await this.repo.push();
        } catch (error) {
          await this.repo.restore(head);
          throw error;
        }
        return output;
      } catch (error) {
        await this.repo.restore(head);
        throw error;
      }
    } finally {
      await this.repo.releaseLock(token);
    }
  }

  /** 写文件、删同源旧文件、提交——都在调用方给定的复位保护之内。 */
  private async archive(
    input: DocumentArchiveInput,
    body: string,
    segments: string[],
    alsoBelongs: string[],
  ): Promise<DocumentArchiveOutput> {
    const categoryPath = segments.join('/');
    const exists = await this.repo.categoryExists(segments);
    if (!exists && !input.newCategoryReason?.trim()) {
      const tree = await this.repo.listCategories();
      throw new KnowledgeRepoError(
        'invalid_category',
        `分类「${categoryPath}」还不存在。优先复用现有分类（哪怕只是近似）；确实都装不下时再带上 newCategoryReason 新建。现有分类：\n${
          tree.length ? tree.join('\n') : '（空仓库，还没有任何分类）'
        }`,
      );
    }

    const sameSource = await this.repo.findFilesBySourceId(input.sourceId);
    const existing = await this.repo.listFileNames(segments);
    const fileName = fileNameFor(
      input.title,
      input.sourceId,
      existing.filter(name => !sameSource.includes(`${categoryPath}/${name}`)),
    );
    const relativePath = `${categoryPath}/${fileName}`;

    await this.repo.writeFile(
      relativePath,
      buildMarkdown(
        {
          title: input.title,
          sourceType: input.sourceType,
          sourceId: input.sourceId,
          sourceUrl: input.sourceUrl,
          originalTime: input.originalTime,
          archivedAt: new Date().toISOString(),
          sender: input.sender,
          attachments: input.attachments,
          alsoBelongs,
        },
        body,
      ),
    );
    // 同源覆盖：旧文件（可能因改名换了路径）在同一次提交里删掉
    for (const old of sameSource) {
      if (old !== relativePath) await this.repo.removeFile(old);
    }

    const commit = await this.repo.commit(
      `archive(${input.sourceType}): ${input.title}\n\nsource: ${input.sourceId}${
        input.newCategoryReason?.trim()
          ? `\nnew-category: ${categoryPath} — ${input.newCategoryReason.trim()}`
          : ''
      }`,
    );
    const output: DocumentArchiveOutput = {
      path: relativePath,
      commit,
      categoryTree: await this.repo.listCategories(),
      images: { saved: 0, failed: [] },
    };
    this.logger.info(`archived ${relativePath} @${commit}`);
    return output;
  }

  /** rawFile（落盘的原文）优先；两者都空即明确报错，不写空文件。 */
  private async readBody(
    input: DocumentArchiveInput,
    workDir: string,
  ): Promise<string> {
    if (input.rawFile) {
      const file = await this.workspace.readFile(input.rawFile, workDir);
      if (!file) {
        throw new KnowledgeRepoError(
          'no_content',
          `rawFile 在工作目录里不存在：${input.rawFile}`,
        );
      }
      return file.content;
    }
    if (input.content?.trim()) return input.content;
    throw new KnowledgeRepoError(
      'no_content',
      'content 与 rawFile 都为空，没有可归档的原文',
    );
  }
}

export { config };
