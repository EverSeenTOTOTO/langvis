import { Inject } from '@nestjs/common';
import { tool } from '@/server/modules/agent/application/tools/register-tool';
import type { Logger } from '@/server/utils/logger';
import { ToolIds } from '@/shared/constants';
import type { ToolConfig } from '@/shared/types';
import { wrapUntrusted } from '@/shared/utils';
import { Tool } from '@/server/modules/agent/domain/model/tool.base';
import type { ToolCallContext } from '@/server/modules/agent/domain/port/tool-call-context.port';
import type { RunEvent } from '@/shared/types/events';
import type { WorkspacePort } from '@/server/infrastructure/workspace/workspace.port';
import { WORKSPACE_PORT } from '@/server/infrastructure/workspace/workspace.port';
import { Prompt } from '@/server/shared/prompt';
import type {
  DocumentMetadataExtractInput,
  DocumentMetadataExtractOutput,
} from './config';
import { config } from './config';

const systemPrompt = Prompt.empty()
  .with(
    'Role & Goal',
    'You are a document analysis assistant. Analyze the document content and extract metadata.',
  )
  .with(
    'Categories',
    `Categories and their metadata fields:
- tech_blog: platform (发布平台), techStack (技术栈数组)
- social_media: platform (来源平台), author (作者), publishedAt (发布时间)
- paper: authors (作者数组), venue (会议/期刊), year (年份)
- documentation: library (库名), version (版本)
- news: source (来源), publishedAt (发布时间), region (地区)
- other: 自由发挥`,
  )
  .with(
    'Output Format',
    `Respond ONLY with valid JSON in this exact format:
{
  "title": "文档标题",
  "summary": "一句话摘要（不超过50字）",
  "keywords": ["关键词1", "关键词2", "关键词3"],
  "category": "分类（tech_blog/social_media/paper/documentation/news/other）",
  "metadata": {
    // 根据分类提取对应字段
  }
}`,
  );

@tool(ToolIds.DOCUMENT_METADATA_EXTRACT)
export default class DocumentMetadataExtractTool extends Tool<DocumentMetadataExtractOutput> {
  readonly id!: string;
  readonly config!: ToolConfig;
  protected readonly logger!: Logger;

  constructor(
    @Inject(WORKSPACE_PORT)
    private readonly workspace: WorkspacePort,
  ) {
    super();
  }

  async *call(
    ctx: ToolCallContext,
  ): AsyncGenerator<RunEvent, DocumentMetadataExtractOutput, void> {
    const data = ctx.input as unknown as DocumentMetadataExtractInput;
    const { sourceUrl, sourceType } = data;

    // content 与 rawFile 二选一（schema 表达不了 XOR）：都不带时明确报错，而非静默分析空串。
    if (!data.rawFile && !data.content) {
      throw new Error(
        'Invalid input: either `content` (inline text) or `rawFile` (filename in workDir) is required.',
      );
    }

    // rawFile（盘上 offload 件）优先于 content：工具自读全文，避免大块原文回流上下文。
    const content = data.rawFile
      ? await this.readWorkFile(ctx.workDir, data.rawFile)
      : (data.content ?? '');

    const truncatedContent =
      content.length > 8000 ? content.slice(0, 8000) : content;

    const userPrompt = `Analyze this document:
${sourceUrl ? `Source URL: ${sourceUrl}\n` : ''}${sourceType ? `Source Type: ${sourceType}\n` : ''}

Document Content:
${wrapUntrusted(truncatedContent)}`;

    yield {
      type: 'tool_progress',
      callId: ctx.callId,
      data: {
        message: `Analyzing document content (${Math.round(truncatedContent.length / 1024)}KB) via LLM...`,
        data: { sourceUrl, sourceType },
      },
    };

    const responseContent = await ctx.llm.chatContent(
      ctx.runtimeConfig.model?.modelId,
      {
        messages: [
          { role: 'system', content: systemPrompt.build() },
          { role: 'user', content: userPrompt },
        ],
        response_format: { type: 'json_object' },
        temperature: 0.3,
      },
      ctx.signal,
    );

    if (!responseContent) {
      throw new Error(
        'LLM returned empty response when extracting metadata. ' +
          'This may be due to: (1) content too short or empty, (2) content in unsupported language, ' +
          '(3) LLM service temporarily unavailable. ' +
          'Try: provide longer content, or check LLM service status.',
      );
    }

    let parsed: DocumentMetadataExtractOutput;
    try {
      parsed = JSON.parse(responseContent);
    } catch {
      // 失败日志由工具管线统一记（ToolCall.execute → recordErr('tool')）：这里只抛带预览的原因，不再把整段回包另写一行。
      throw new Error(
        `Failed to parse LLM response as JSON. ` +
          `The LLM may have returned malformed output. ` +
          `Try: (1) retry the operation, (2) use a different model with better JSON formatting, ` +
          `(3) check if content contains special characters that confuse the model. ` +
          `Response preview: ${responseContent?.slice(0, 100)}...`,
      );
    }

    const output: DocumentMetadataExtractOutput = {
      title: parsed.title || 'Untitled',
      summary: parsed.summary?.slice(0, 50) || '',
      keywords: coerceKeywords(parsed.keywords),
      category: parsed.category || 'other',
      metadata: parsed.metadata || {},
    };

    yield {
      type: 'tool_progress',
      callId: ctx.callId,
      data: {
        message: `Extracted: "${output.title}" (${output.category})`,
        data: {
          title: output.title,
          category: output.category,
          keywordCount: output.keywords.length,
        },
      },
    };

    return output;
  }

  private async readWorkFile(
    workDir: string,
    filename: string,
  ): Promise<string> {
    const result = await this.workspace.readFile(filename, workDir);
    if (!result) {
      throw new Error(`rawFile not found in workDir: ${filename}`);
    }
    return result.content;
  }
}

function coerceKeywords(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter(k => typeof k === 'string');
  if (typeof value === 'string') {
    return value
      .split(/[,，;；\s]+/)
      .map(k => k.trim())
      .filter(k => k);
  }
  return [];
}

export { config };
