import { Inject } from '@nestjs/common';
import {
  ConversationEventEntity,
  type ConversationEvent,
} from '@/shared/entities/ConversationEvent';
import type { AppendEventInput } from '../../domain/port/conversation-event.repository.port';
import {
  HISTORY_WINDOW_TURNS,
  type ConversationEventRepositoryPort,
} from '../../domain/port/conversation-event.repository.port';
import { MoreThanOrEqual } from 'typeorm';
import { DatabaseService } from '@/server/infrastructure/database/database.service';

export class ConversationEventRepository
  implements ConversationEventRepositoryPort
{
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  async append(
    conversationId: string,
    events: AppendEventInput[],
  ): Promise<ConversationEvent[]> {
    if (events.length === 0) return [];
    // seq 分配纪律同 messages 时代:会话级 advisory xact lock 串行化 MAX+1;
    // repo.manager 已被 ALS 补丁绑到本事务。
    return this.db.transaction(async () => {
      const repo = this.db.getRepository(ConversationEventEntity);
      await repo.query(
        `SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`,
        [conversationId],
      );
      const maxRows: Array<{ max: string | number }> = await repo.query(
        `SELECT COALESCE(MAX(seq), 0) AS max FROM conversation_events WHERE "conversationId" = $1`,
        [conversationId],
      );
      let next = Number(maxRows[0]?.max ?? 0) + 1;
      const at = new Date();
      const rows = events.map(data =>
        repo.create({
          id: data.id,
          conversationId,
          seq: next++,
          type: data.type,
          runId: data.runId ?? null,
          payload: data.payload,
          at,
        }),
      );
      return await repo.save(rows);
    });
  }

  async acquireConversationLock(conversationId: string): Promise<void> {
    const repo = this.db.getRepository(ConversationEventEntity);
    await repo.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      conversationId,
    ]);
  }

  async findByConversationId(
    conversationId: string,
  ): Promise<ConversationEvent[]> {
    const repo = this.db.getRepository(ConversationEventEntity);
    return await repo.find({
      where: { conversationId },
      order: { seq: 'ASC' },
    });
  }

  async findRecentByConversation(
    conversationId: string,
    turns: number = HISTORY_WINDOW_TURNS,
  ): Promise<ConversationEvent[]> {
    const repo = this.db.getRepository(ConversationEventEntity);
    // 锚点 = 第 turns 条最新提问的 seq;没有那么多提问就从头的 0 起。两次查询各走一个索引,读取量以 turns 轮封顶。
    const anchorRows: Array<{ seq: string | number }> = await repo.query(
      `SELECT seq FROM conversation_events
       WHERE "conversationId" = $1 AND type = 'user_input'
       ORDER BY seq DESC OFFSET $2 LIMIT 1`,
      [conversationId, Math.max(turns - 1, 0)],
    );
    const from = anchorRows[0] ? Number(anchorRows[0].seq) : 0;
    return repo.find({
      where: { conversationId, seq: MoreThanOrEqual(from) },
      order: { seq: 'ASC' },
    });
  }

  async findByRunId(
    conversationId: string,
    runId: string,
  ): Promise<ConversationEvent[]> {
    const repo = this.db.getRepository(ConversationEventEntity);
    return await repo.find({
      where: { conversationId, runId },
      order: { seq: 'ASC' },
    });
  }

  async deleteFromSeq(conversationId: string, seq: number): Promise<number> {
    const repo = this.db.getRepository(ConversationEventEntity);
    const result = await repo
      .createQueryBuilder()
      .delete()
      .from(ConversationEventEntity)
      .where('conversationId = :conversationId', { conversationId })
      .andWhere('seq >= :seq', { seq })
      .execute();
    return result.affected ?? 0;
  }

  async statsForConversations(
    conversationIds: string[],
  ): Promise<Map<string, { count: number; lastUserMessage: string | null }>> {
    const result = new Map<
      string,
      { count: number; lastUserMessage: string | null }
    >();
    if (conversationIds.length === 0) return result;
    const repo = this.db.getRepository(ConversationEventEntity);

    const countRows = await repo
      .createQueryBuilder('e')
      .select('e.conversationId', 'cid')
      .addSelect('COUNT(*)', 'n')
      .where('e.conversationId IN (:...ids)', { ids: conversationIds })
      .andWhere('e.type = :type', { type: 'user_input' })
      .groupBy('e.conversationId')
      .getRawMany();
    for (const row of countRows)
      result.set(row.cid, { count: Number(row.n), lastUserMessage: null });

    const latestRows: Array<{
      cid: string;
      content: string | null;
    }> = await repo.query(
      `SELECT DISTINCT ON ("conversationId") "conversationId" AS cid,
              payload->>'content' AS content
       FROM conversation_events
       WHERE "conversationId" = ANY($1) AND type = 'user_input'
       ORDER BY "conversationId", seq DESC`,
      [conversationIds],
    );
    for (const row of latestRows) {
      const stat = result.get(row.cid) ?? { count: 0, lastUserMessage: null };
      stat.lastUserMessage = row.content?.slice(0, 60) ?? null;
      result.set(row.cid, stat);
    }
    return result;
  }
}
