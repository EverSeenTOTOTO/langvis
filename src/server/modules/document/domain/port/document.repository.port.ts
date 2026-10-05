import type {
  DocumentDetail,
  ListDocumentsResponse,
} from '@/shared/dto/controller/document.dto';
import {
  DocumentCategory,
  DocumentMetadata,
  DocumentSourceType,
} from '@/shared/entities/Document';

export interface DocumentRepositoryPort {
  listDocuments(params: {
    keyword?: string;
    category?: DocumentCategory;
    startTime?: string;
    endTime?: string;
    page?: number;
    pageSize?: number;
  }): Promise<ListDocumentsResponse>;

  getDocumentById(id: string): Promise<DocumentDetail | null>;

  deleteDocument(id: string): Promise<boolean>;

  /** 聚合落库:文档 + 带向量的分块,单事务原子写。 */
  saveDocumentWithChunks(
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
  ): Promise<{ documentId: string; chunkCount: number }>;

  /** 向量近邻检索:返回 chunk 与所属文档摘要,按距离升序。 */
  searchChunks(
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
  >;
}
