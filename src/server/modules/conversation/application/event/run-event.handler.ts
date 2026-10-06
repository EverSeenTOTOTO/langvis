import { Inject } from '@nestjs/common';
import { EventsHandler } from '@nestjs/cqrs';
import { RunEvent } from '@/server/modules/agent/contracts';
import { SessionManager } from '../service/session-manager';
import { RunMessageProjector } from '../service/run-message-projector';

/** 会话收到 agent 的每条富化事件，缓冲 + SSE 桥接；轮次工件分流消息投影器。 */
@EventsHandler(RunEvent)
export class RunEventHandler {
  constructor(
    @Inject(SessionManager) private sessionManager: SessionManager,
    @Inject(RunMessageProjector)
    private readonly projector: RunMessageProjector,
  ) {}

  async handle(event: RunEvent): Promise<void> {
    const { conversationId, messageId, event: enriched } = event.payload;
    this.sessionManager.handleRunEvent(conversationId, messageId, enriched);
    if (
      enriched.type === 'round' ||
      enriched.type === 'observation' ||
      enriched.type === 'snapshot'
    ) {
      this.projector.enqueueAppend(conversationId, enriched.runId, enriched);
    }
  }
}
