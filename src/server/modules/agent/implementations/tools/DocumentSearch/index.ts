import { Inject } from '@nestjs/common';
import { tool } from '@/server/modules/agent/application/tools/register-tool';
import { ToolIds } from '@/shared/constants';
import type { Logger } from '@/server/utils/logger';
import type { ToolConfig } from '@/shared/types';
import { Tool } from '@/server/modules/agent/domain/model/tool.base';
import type { ToolCallContext } from '@/server/modules/agent/domain/port/tool-call-context.port';
import type { RunEvent } from '@/shared/types/events';
import { ToolService } from '@/server/modules/agent/application/service/tool.service';
import type { DocumentRepositoryPort } from '@/server/modules/document/document.di-tokens';
import { DOCUMENT_REPOSITORY } from '@/server/modules/document/document.di-tokens';
import type { DocumentSearchInput, DocumentSearchOutput } from './config';
import { config } from './config';

@tool(ToolIds.DOCUMENT_SEARCH)
export default class DocumentSearchTool extends Tool<DocumentSearchOutput> {
  readonly id!: string;
  readonly config!: ToolConfig;
  protected readonly logger!: Logger;

  constructor(
    @Inject(DOCUMENT_REPOSITORY)
    private readonly repo: DocumentRepositoryPort,
    @Inject(ToolService) private readonly toolService: ToolService,
  ) {
    super();
  }

  async *call(
    ctx: ToolCallContext,
  ): AsyncGenerator<RunEvent, DocumentSearchOutput, void> {
    const data = ctx.input as unknown as DocumentSearchInput;
    const { query, limit = 10, threshold } = data;

    yield {
      type: 'tool_progress',
      callId: ctx.callId,
      data: {
        message: `Generating embedding for query: "${query.slice(0, 50)}${query.length > 50 ? '...' : ''}"`,
        data: { queryLength: query.length },
      },
    };

    const embedTool = this.toolService.resolve(ToolIds.EMBEDDING_GENERATE)!;
    const embedOut = yield* embedTool.call({
      ...ctx,
      input: { chunks: [{ content: query, index: 0 }] },
    });
    const embedResult = embedOut as { embeddings: number[][] };

    const queryVector = embedResult.embeddings[0]!;

    const rows = await this.repo.searchChunks(queryVector, limit);

    const results = rows
      .map(row => ({
        chunkId: row.chunkId,
        content: row.content,
        similarity: 1 - row.distance,
        document: row.document,
      }))
      .filter(r => (threshold ? r.similarity >= threshold : true));

    this.logger.info(
      `Found ${results.length} results for query: "${query.slice(0, 50)}..."`,
    );

    yield {
      type: 'tool_progress',
      callId: ctx.callId,
      data: {
        message: `Found ${results.length} relevant chunks from ${new Set(results.map((r: (typeof results)[0]) => r.document.id)).size} documents`,
        data: {
          resultCount: results.length,
          topSimilarity: results[0]?.similarity?.toFixed(3),
        },
      },
    };

    return { results };
  }
}

export { config };
