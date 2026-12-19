import { Inject } from '@nestjs/common';
import type {
  DocumentDetail,
  DocumentListItem,
  ListDocumentsResponse,
} from '@/shared/dto/controller/document.dto';
import {
  DocumentCategory,
  DocumentEntity,
  DocumentMetadata,
  DocumentSourceType,
} from '@/shared/entities/Document';
import { DocumentChunkEntity } from '@/shared/entities/DocumentChunk';
import { Between, LessThanOrEqual, Like, MoreThanOrEqual } from 'typeorm';
import type { DocumentRepositoryPort } from '../../domain/port/document.repository.port';
import { DatabaseService } from '@/server/infrastructure/database/database.service';
import type { TransactionPort } from '@/server/infrastructure/database/transaction.port';
import { TRANSACTION_PORT } from '@/server/infrastructure/database/transaction.port';

export class DocumentRepository implements DocumentRepositoryPort {
  constructor(
    @Inject(DatabaseService) private readonly db: DatabaseService,
    @Inject(TRANSACTION_PORT) private readonly tx: TransactionPort,
  ) {}

  async listDocuments(params: {
    keyword?: string;
    category?: DocumentCategory;
    startTime?: string;
    endTime?: string;
    page?: number;
    pageSize?: number;
  }): Promise<ListDocumentsResponse> {
    const documentRepository = this.db.getRepository(DocumentEntity);

    const page = params.page ?? 1;
    const pageSize = params.pageSize ?? 10;
    const skip = (page - 1) * pageSize;

    const baseConditions: Record<string, any> = {};

    if (params.category) {
      baseConditions.category = params.category;
    }

    if (params.startTime || params.endTime) {
      const startDate = params.startTime
        ? new Date(params.startTime)
        : undefined;
      const endDate = params.endTime ? new Date(params.endTime) : undefined;

      if (startDate && endDate) {
        baseConditions.createdAt = Between(startDate, endDate);
      } else if (startDate) {
        baseConditions.createdAt = MoreThanOrEqual(startDate);
      } else if (endDate) {
        baseConditions.createdAt = LessThanOrEqual(endDate);
      }
    }

    let where: Record<string, any> | Record<string, any>[];
    if (params.keyword) {
      where = [
        { ...baseConditions, title: Like(`%${params.keyword}%`) },
        { ...baseConditions, keywords: Like(`%${params.keyword}%`) },
      ];
    } else {
      where = baseConditions;
    }

    const [items, total] = await documentRepository.findAndCount({
      where,
      order: { createdAt: 'DESC' },
      skip,
      take: pageSize,
      select: [
        'id',
        'title',
        'summary',
        'keywords',
        'category',
        'sourceType',
        'sourceUrl',
        'createdAt',
        'updatedAt',
      ],
    });

    return {
      items: items as DocumentListItem[],
      total,
      page,
      pageSize,
    };
  }

  async getDocumentById(id: string): Promise<DocumentDetail | null> {
    const documentRepository = this.db.getRepository(DocumentEntity);
    const chunkRepository = this.db.getRepository(DocumentChunkEntity);

    const document = await documentRepository.findOneBy({ id });

    if (!document) {
      return null;
    }

    const chunkCount = await chunkRepository.count({
      where: { documentId: id },
    });

    return {
      ...document,
      chunkCount,
    };
  }

  async deleteDocument(id: string): Promise<boolean> {
    const documentRepository = this.db.getRepository(DocumentEntity);

    const result = await documentRepository.delete(id);

    return result.affected ? result.affected > 0 : false;
  }

  async saveDocumentWithChunks(
    document: {
      title: string;
      summary: string;
      keywords: string[];
      category: DocumentCategory;
      metadata: DocumentMetadata;
      sourceUrl?: string;
      sourceType: DocumentSourceType;
      rawContent: string;
    },
    chunks: ReadonlyArray<{
      content: string;
      index: number;
      metadata?: Record<string, unknown>;
      embedding: number[];
    }>,
  ): Promise<{ documentId: string; chunkCount: number }> {
    // ambient 事务:文档与分块原子落库,work 抛错整体回滚
    return this.tx.transaction(async () => {
      const now = new Date();
      const docRepo = this.db.getRepository(DocumentEntity);
      const doc = docRepo.create({
        title: document.title,
        summary: document.summary,
        keywords: document.keywords,
        category: document.category,
        metadata: document.metadata,
        sourceUrl: document.sourceUrl,
        sourceType: document.sourceType,
        rawContent: document.rawContent,
        createdAt: now,
        updatedAt: now,
      });
      await docRepo.save(doc);

      const chunkRepo = this.db.getRepository(DocumentChunkEntity);
      await chunkRepo.save(
        chunks.map(chunk =>
          chunkRepo.create({
            documentId: doc.id,
            chunkIndex: chunk.index,
            content: chunk.content,
            embedding: chunk.embedding,
            metadata: chunk.metadata,
            createdAt: now,
          }),
        ),
      );
      return { documentId: doc.id, chunkCount: chunks.length };
    });
  }

  async searchChunks(
    queryVector: number[],
    limit: number,
  ): Promise<
    ReadonlyArray<{
      chunkId: string;
      content: string;
      distance: number;
      document: {
        id: string;
        title: string;
        category: string;
        sourceUrl?: string;
      };
    }>
  > {
    const vectorStr = `[${queryVector.join(',')}]`;
    const rows = await this.db.dataSource.query(
      `
      SELECT
        dc.id as "chunkId",
        dc.content,
        dc.embedding <=> $1::vector as distance,
        d.id as "documentId",
        d.title,
        d.category,
        d."sourceUrl"
      FROM document_chunks dc
      JOIN documents d ON dc."documentId" = d.id
      ORDER BY dc.embedding <=> $1::vector
      LIMIT $2
    `,
      [vectorStr, limit],
    );
    return (rows as Array<Record<string, any>>).map(row => ({
      chunkId: row['chunkId'],
      content: row['content'],
      distance: parseFloat(row['distance']),
      document: {
        id: row['documentId'],
        title: row['title'],
        category: row['category'],
        sourceUrl: row['sourceUrl'] ?? undefined,
      },
    }));
  }
}
