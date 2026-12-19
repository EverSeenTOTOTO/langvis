import {
  Conversation,
  ConversationEntity,
} from '@/shared/entities/Conversation';
import type { ConversationRepositoryPort } from '../../domain/port/conversation.repository.port';
import { Inject } from '@nestjs/common';
import { DatabaseService } from '@/server/infrastructure/database/database.service';

// 会话按用户与工作目录组织(没有分组):同目录的会话靠 workspacePath 列出,新的在前。
export class ConversationRepository implements ConversationRepositoryPort {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  async create(
    name: string,
    userId: string,
    config?: Record<string, any> | null,
    workspacePath?: string | null,
    source: Conversation['source'] = 'web',
  ): Promise<Conversation> {
    const conversationRepository = this.db.getRepository(ConversationEntity);
    const conversation = conversationRepository.create({
      name,
      config: config ?? {},
      userId,
      workspacePath: workspacePath ?? null,
      source,
      createdAt: new Date(),
    });
    return await conversationRepository.save(conversation);
  }

  async findById(id: string, userId?: string): Promise<Conversation | null> {
    const conversationRepository = this.db.getRepository(ConversationEntity);
    const where: Record<string, any> = { id };
    if (userId) {
      where.userId = userId;
    }
    return await conversationRepository.findOneBy(where);
  }

  async findByWorkspacePath(
    workspacePath: string,
    userId: string,
  ): Promise<Conversation[]> {
    const conversationRepository = this.db.getRepository(ConversationEntity);
    return await conversationRepository.find({
      where: { workspacePath, userId },
      order: { createdAt: 'DESC' },
    });
  }

  async update(
    id: string,
    name: string,
    userId: string,
    config?: Record<string, any> | null,
  ): Promise<Conversation | null> {
    const conversationRepository = this.db.getRepository(ConversationEntity);
    const conversation = await conversationRepository.findOneBy({ id, userId });
    if (!conversation) return null;

    conversation.name = name;
    if (config !== undefined) {
      conversation.config = config ?? null;
    }
    return await conversationRepository.save(conversation);
  }

  async delete(id: string, userId: string): Promise<boolean> {
    const conversationRepository = this.db.getRepository(ConversationEntity);
    const result = await conversationRepository.delete({ id, userId });
    return result.affected ? result.affected > 0 : false;
  }
}
