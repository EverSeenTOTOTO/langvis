import { EmailEntity } from '@/shared/entities/Email';
import type {
  EmailListItem,
  EmailListParams,
  EmailListResponse,
  EmailRepositoryPort,
} from '../../domain/port/email.repository.port';
import { DatabaseService } from '@/server/infrastructure/database/database.service';
import { Inject } from '@nestjs/common';
import {
  Between,
  LessThanOrEqual,
  Like,
  MoreThanOrEqual,
  type FindOptionsWhere,
} from 'typeorm';

export class EmailRepository implements EmailRepositoryPort {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  private get repository() {
    return this.db.getRepository(EmailEntity);
  }

  async list(params: EmailListParams): Promise<EmailListResponse> {
    const page = params.page ?? 1;
    const pageSize = params.pageSize ?? 20;
    const skip = (page - 1) * pageSize;

    const where: FindOptionsWhere<EmailEntity> = {};

    if (params.from) {
      where.from = Like(`%${params.from}%`);
    }

    if (params.subject) {
      where.subject = Like(`%${params.subject}%`);
    }

    if (params.startDate || params.endDate) {
      const start = params.startDate ? new Date(params.startDate) : undefined;
      const end = params.endDate ? new Date(params.endDate) : undefined;

      if (start && end) {
        where.sentAt = Between(start, end);
      } else if (start) {
        where.sentAt = MoreThanOrEqual(start);
      } else if (end) {
        where.sentAt = LessThanOrEqual(end);
      }
    }

    if (params.status) {
      where.status = params.status;
    }

    // 只取列表页要用的列:正文与邮件头留给详情接口
    const [rows, total] = await this.repository.findAndCount({
      // 未选的列在实体上仍是 undefined 的类字段(键存在、值为空),JSON 序列化时自然不出现
      select: {
        id: true,
        messageId: true,
        from: true,
        fromName: true,
        to: true,
        subject: true,
        sentAt: true,
        receivedAt: true,
        createdAt: true,
        attachmentCount: true,
        attachmentNames: true,
        status: true,
        archivedAt: true,
      },
      where,
      order: { sentAt: 'DESC' },
      skip,
      take: pageSize,
    });
    const items = rows as EmailListItem[];

    return { items, total, page, pageSize };
  }

  async getById(id: string): Promise<EmailEntity | null> {
    return this.repository.findOneBy({ id });
  }

  async getByMessageId(messageId: string): Promise<EmailEntity | null> {
    return this.repository.findOneBy({ messageId });
  }

  async existsByMessageId(messageId: string): Promise<boolean> {
    const count = await this.repository.count({ where: { messageId } });
    return count > 0;
  }

  async save(email: EmailEntity): Promise<EmailEntity> {
    return this.repository.save(email);
  }

  async deleteById(id: string): Promise<boolean> {
    const result = await this.repository.delete(id);
    return (result.affected ?? 0) > 0;
  }

  async updateStatus(
    id: string,
    status: 'unarchived' | 'archived',
  ): Promise<boolean> {
    const email = await this.repository.findOneBy({ id });
    if (!email) return false;

    email.status = status;
    if (status === 'archived') {
      email.archivedAt = new Date();
    }

    await this.repository.save(email);
    return true;
  }
}
