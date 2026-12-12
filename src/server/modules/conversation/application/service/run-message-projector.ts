import { Inject } from '@nestjs/common';
import { CONVERSATION_EVENT_REPOSITORY } from '../../conversation.di-tokens';
import type {
  AppendEventInput,
  ConversationEventRepositoryPort,
} from '../../domain/port/conversation-event.repository.port';
import { SessionManager } from './session-manager';
import Logger from '@/server/utils/logger';

// RunEvent → 事件日志写入器：轮次工件与 run 生命周期实时追加（类型化事件,唯一事实源）。
// per-conversation 链式队列串行化；append 失败仅告警不毒化（部分唯一索引幂等,撞即吞）。
export class RunMessageProjector {
  private readonly logger = Logger.child({ source: 'RunMessageProjector' });
  private readonly tails = new Map<string, Promise<void>>();

  constructor(
    @Inject(CONVERSATION_EVENT_REPOSITORY)
    private readonly eventRepo: ConversationEventRepositoryPort,
    @Inject(SessionManager)
    private readonly sessionManager: SessionManager,
  ) {}

  /** RunEvent：轮次/快照工件追加落库，完成后镜像进 ctx。 */
  enqueueAppend(
    conversationId: string,
    runId: string,
    event: {
      type: 'round' | 'observation' | 'snapshot';
      content: string;
    },
  ): void {
    this.chain(conversationId, async () => {
      const [row] = await this.appendEvent(conversationId, {
        type:
          event.type === 'round'
            ? 'assistant_output'
            : event.type === 'observation'
              ? 'tool_result'
              : 'run_snapshot',
        runId,
        payload:
          event.type === 'observation'
            ? { observation: event.content }
            : { content: event.content },
      });
      if (row) this.sessionManager.appendContextEvent(conversationId, row);
    });
  }

  /** run 生命周期 → 事件日志(部分唯一索引幂等,撞索引=并发终态,吞)+ ctx 镜像。 */
  appendLifecycle(conversationId: string, event: AppendEventInput): void {
    this.chain(conversationId, async () => {
      const [row] = await this.appendEvent(conversationId, event);
      if (row) this.sessionManager.appendContextEvent(conversationId, row);
    });
  }

  private async appendEvent(
    conversationId: string,
    event: AppendEventInput,
  ): Promise<ReturnType<ConversationEventRepositoryPort['append']>> {
    try {
      return await this.eventRepo.append(conversationId, [event]);
    } catch (err) {
      this.logger.warn(`event append failed`, {
        conversationId,
        type: event.type,
        err: (err as Error)?.message ?? err,
      });
      return [];
    }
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
