import { Inject } from '@nestjs/common';
import { Role } from '@/shared/entities/Message';
import type { Message } from '@/shared/types/entities';
import { MESSAGE_REPOSITORY } from '../../conversation.di-tokens';
import type { MessageRepositoryPort } from '../../domain/port/message.repository.port';
import { SessionManager } from './session-manager';
import Logger from '@/server/utils/logger';

// RunEvent → 消息投影器：轮次定稿工件实时追加进会话消息日志（kind 标记 + agentRunId），placeholder 在
// RunStarted 镜像。per-conversation 链式队列串行化（入队序 = 事件序 = seq 序）；append 失败仅告警不毒化队列。
export class RunMessageProjector {
  private readonly logger = Logger.child({ source: 'RunMessageProjector' });
  private readonly tails = new Map<string, Promise<void>>();

  constructor(
    @Inject(MESSAGE_REPOSITORY)
    private readonly messageRepo: MessageRepositoryPort,
    @Inject(SessionManager)
    private readonly sessionManager: SessionManager,
  ) {}

  /** RunStarted：占位行经同一队列镜像（load 含 agentRunId 落库），保证先于首条轮次行。 */
  enqueuePlaceholder(
    conversationId: string,
    load: () => Promise<Message | null>,
  ): void {
    this.chain(conversationId, async () => {
      const row = await load();
      if (row) this.sessionManager.upsertContextRow(conversationId, row);
    });
  }

  /** RunEvent：轮次/快照工件追加落库，完成后镜像进 ctx。 */
  enqueueAppend(
    conversationId: string,
    runId: string,
    event: {
      type: 'round' | 'observation' | 'snapshot';
      content: string;
    },
  ): void {
    const kind =
      event.type === 'round'
        ? 'run_action'
        : event.type === 'observation'
          ? 'run_observation'
          : 'run_snapshot';
    this.chain(conversationId, async () => {
      const [row] = await this.messageRepo.batchCreate(conversationId, [
        {
          role: event.type === 'round' ? Role.ASSIST : Role.USER,
          content: event.content,
          meta: { kind },
          agentRunId: runId,
          createdAt: new Date(),
        },
      ]);
      if (row) this.sessionManager.upsertContextRow(conversationId, row);
    });
  }

  /** turn 收尾屏障：等该会话在飞追加全部落库后再跑 turn-end 策略。 */
  drain(conversationId: string): Promise<void> {
    return this.tails.get(conversationId) ?? Promise.resolve();
  }

  private chain(conversationId: string, op: () => Promise<void>): void {
    const next = (this.tails.get(conversationId) ?? Promise.resolve())
      .then(op)
      .catch(err => {
        this.logger.warn(`round append failed — detail row missing`, {
          conversationId,
          err: (err as Error)?.message ?? err,
        });
      });
    this.tails.set(conversationId, next);
    next.finally(() => {
      if (this.tails.get(conversationId) === next) {
        this.tails.delete(conversationId);
      }
    });
  }
}
