import { ToolConfig } from '@/shared/types';

export type ArchiveSourceType = 'web' | 'email' | 'text';

export interface DocumentArchiveInput {
  title: string;
  /** 原文正文（短内容）；与 rawFile 二选一。 */
  content?: string;
  /** 工作目录里存放原文的文件名（被系统落盘的大内容）；优先于 content。 */
  rawFile?: string;
  sourceType: ArchiveSourceType;
  /** 来源标识：网页用规范化 URL，邮件用邮件 id。同一来源再次归档覆盖同一文件。 */
  sourceId: string;
  sourceUrl?: string;
  /** 内容的原始时间（发布时间 / 发送时间），ISO 8601。 */
  originalTime?: string;
  sender?: string;
  attachments?: string[];
  /** 分类路径，用 / 分隔，最多三层，例如「技术/前端」。 */
  category: string;
  /** 分类目录不存在时必填：说明为什么现有分类都装不下。 */
  newCategoryReason?: string;
  /** 除所在分类外的其他归属，每项一条分类路径。 */
  alsoBelongs?: string[];
}

export interface DocumentArchiveOutput {
  /** 相对仓库根的文件路径。 */
  path: string;
  /** 本次提交的短 hash。 */
  commit: string;
  /** 全部分类路径（归档后），供下一次归档选分类用。 */
  categoryTree: string[];
  /** 网页归档时落地的图片数，与下载失败、保留远端链接的图片 URL。 */
  images: { saved: number; failed: string[] };
}

export const config: ToolConfig<DocumentArchiveInput, DocumentArchiveOutput> = {
  name: 'document_archive',
  kind: 'write',
  group: 'documents',
  description:
    'Archive one piece of content into the knowledge base as a markdown file and commit it (one archive = one commit, pushed). ' +
    'Pick an EXISTING category path whenever one fits, even approximately; create a new category only when none does and explain why. ' +
    'Returns the file path, the commit hash and the full category tree.',
  inputSchema: {
    type: 'object',
    properties: {
      title: {
        type: 'string',
        description: 'Document title; the file name is derived from it.',
      },
      content: {
        type: 'string',
        nullable: true,
        description:
          'Full original text in markdown (short content only). Omit when passing rawFile.',
      },
      rawFile: {
        type: 'string',
        nullable: true,
        description:
          'Filename in workDir holding the full content (an offloaded web_fetch/email result). Takes precedence over content — the tool reads the file itself.',
      },
      sourceType: {
        type: 'string',
        enum: ['web', 'email', 'text'],
      },
      sourceId: {
        type: 'string',
        description:
          'Identity of the source: canonical URL for web, email id for email. Re-archiving the same sourceId overwrites the same file.',
      },
      sourceUrl: { type: 'string', nullable: true },
      originalTime: {
        type: 'string',
        nullable: true,
        description: 'ISO 8601 time of the content itself (published / sent).',
      },
      sender: { type: 'string', nullable: true },
      attachments: {
        type: 'array',
        items: { type: 'string' },
        nullable: true,
        description: 'Attachment file names only (contents are not archived).',
      },
      category: {
        type: 'string',
        description:
          'Category path separated by "/", up to 3 levels, e.g. "技术/前端".',
      },
      newCategoryReason: {
        type: 'string',
        nullable: true,
        description:
          'Required when the category directory does not exist yet: why no existing category fits.',
      },
      alsoBelongs: {
        type: 'array',
        items: { type: 'string' },
        nullable: true,
        description:
          'Other categories this document belongs to (category paths).',
      },
    },
    required: ['title', 'sourceType', 'sourceId', 'category'],
  } as any,
  outputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string' },
      commit: { type: 'string' },
      categoryTree: { type: 'array', items: { type: 'string' } },
      images: {
        type: 'object',
        properties: {
          saved: { type: 'number' },
          failed: { type: 'array', items: { type: 'string' } },
        },
        required: ['saved', 'failed'],
      },
    },
    required: ['path', 'commit', 'categoryTree', 'images'],
  } as any,
};
