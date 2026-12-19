import type { Conversation } from '@/shared/types/entities';

export interface ConversationRepositoryPort {
  create(
    name: string,
    userId: string,
    config?: Record<string, any> | null,
    workspacePath?: string | null,
    source?: Conversation['source'],
  ): Promise<Conversation>;

  findById(id: string, userId?: string): Promise<Conversation | null>;

  findByWorkspacePath(
    workspacePath: string,
    userId: string,
  ): Promise<Conversation[]>;

  update(
    id: string,
    name: string,
    userId: string,
    config?: Record<string, any> | null,
  ): Promise<Conversation | null>;

  delete(id: string, userId: string): Promise<boolean>;
}
