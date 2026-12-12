import { Inject } from '@nestjs/common';
import { EventsHandler } from '@nestjs/cqrs';
import {
  RunLifecycleEnded,
  RunLifecycleStarted,
} from '@/server/modules/agent/contracts';
import { RunMessageProjector } from '../service/run-message-projector';

/** run 生命周期(全 run 含子 agent)→ 事件日志。部分唯一索引幂等:并发终态/重复发布撞索引即吞。 */
@EventsHandler(RunLifecycleStarted)
export class RunLifecycleStartedHandler {
  constructor(
    @Inject(RunMessageProjector)
    private readonly projector: RunMessageProjector,
  ) {}

  handle(event: RunLifecycleStarted): void {
    const { conversationId, runId, parentRunId } = event.payload;
    this.projector.appendLifecycle(conversationId, {
      type: 'run_started',
      runId,
      ...(parentRunId && { parentRunId }),
      payload: {},
    });
  }
}

@EventsHandler(RunLifecycleEnded)
export class RunLifecycleEndedHandler {
  constructor(
    @Inject(RunMessageProjector)
    private readonly projector: RunMessageProjector,
  ) {}

  handle(event: RunLifecycleEnded): void {
    const { conversationId, runId, parentRunId, status, reason } =
      event.payload;
    this.projector.appendLifecycle(conversationId, {
      type: 'run_ended',
      runId,
      ...(parentRunId && { parentRunId }),
      payload: { status, ...(reason && { reason }) },
    });
  }
}
