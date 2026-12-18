import { ToolConfig } from '@/shared/types';

export interface DocumentMetadataExtractInput {
  /** 与 rawFile 二选一：inline 正文或盘上 offload 件（schema 表达不了 XOR，运行时校验）。 */
  content?: string;
  rawFile?: string;
  sourceUrl?: string;
  sourceType?: string;
}

export interface DocumentMetadataExtractOutput {
  title: string;
  summary: string;
  keywords: string[];
  category: string;
  metadata: Record<string, unknown>;
}

export const config: ToolConfig<
  DocumentMetadataExtractInput,
  DocumentMetadataExtractOutput
> = {
  name: 'Meta Extract Tool',
  kind: 'read',
  group: 'documents',
  description: 'Extract structured metadata from document content.',
  inputSchema: {
    type: 'object',
    properties: {
      content: {
        type: 'string',
        nullable: true,
        description:
          'The document content to analyze (inline text). Provide either this or `rawFile`.',
      },
      rawFile: {
        type: 'string',
        nullable: true,
        description:
          'Filename in workDir holding the full content (e.g. an offloaded web_fetch/email result). If provided, takes precedence over content — the tool reads the file itself, avoiding loading the full text into context.',
      },
      sourceUrl: {
        type: 'string',
        nullable: true,
        description: 'The source URL of the document (helpful for context)',
      },
      sourceType: {
        type: 'string',
        nullable: true,
        description: 'The source type (web, file, text)',
      },
    },
  },
  outputSchema: {
    type: 'object',
    properties: {
      title: {
        type: 'string',
        description: 'The document title',
      },
      summary: {
        type: 'string',
        description: 'A one-sentence summary (max 50 chars)',
      },
      keywords: {
        type: 'array',
        items: { type: 'string' },
        description: 'Keywords extracted from the document',
      },
      category: {
        type: 'string',
        description:
          'Document category: tech_blog, social_media, paper, documentation, news, other',
      },
      metadata: {
        type: 'object',
        description: 'Dynamic metadata based on category',
      },
    },
    required: ['title', 'summary', 'keywords', 'category', 'metadata'],
  },
};
