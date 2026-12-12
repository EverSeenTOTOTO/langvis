import type { EnrichedEvent } from '@/shared/types/events';

// Agent run 领域事件契约——agent 拥有并外发，conv 及其它订阅方按需 import。
// Run* 为 @nestjs/cqrs 事件类；CancelRun 暂留字符串走旧 EventBus（Phase 4 统一）。

/** agent→conv：run 开始（conv 据此 registerRun——turnId 键）。 */
export class RunStarted {
  readonly type = 'run_started' as const;
  readonly occurredAt = Date.now();

  constructor(
    readonly aggregateId: string,
    readonly payload: RunStartedPayload,
  ) {}
}

/** agent→conv：run 的每条富化事件（conv 据此 SSE 桥接 + 缓冲）。 */
export class RunEvent {
  readonly type = 'run_event' as const;
  readonly occurredAt = Date.now();

  constructor(
    readonly aggregateId: string,
    readonly payload: RunEventPayload,
  ) {}
}

/** conv→agent：请求取消某 run（executor.cancel；cancelled 事件经 RunEvent 回流）。 */
export class CancelRun {
  readonly type = 'cancel_run' as const;
  readonly occurredAt = Date.now();

  constructor(
    readonly aggregateId: string,
    readonly payload: CancelRunPayload,
  ) {}
}

/** agent→conv：run 终态（conv 据此收尾维护 + 出队排队 turn）。 */
export class RunCompleted {
  readonly type = 'run_completed' as const;
  readonly occurredAt = Date.now();

  constructor(
    readonly aggregateId: string,
    readonly payload: RunCompletedPayload,
  ) {}
}

/** agent→conv：run 生命周期开/终(全 run 含子 agent;conv 落事件日志,幂等)。 */
export class RunLifecycleStarted {
  readonly type = 'run_lifecycle_started' as const;
  readonly occurredAt = Date.now();

  constructor(
    readonly aggregateId: string,
    readonly payload: RunLifecycleStartedPayload,
  ) {}
}

export class RunLifecycleEnded {
  readonly type = 'run_lifecycle_ended' as const;
  readonly occurredAt = Date.now();

  constructor(
    readonly aggregateId: string,
    readonly payload: RunLifecycleEndedPayload,
  ) {}
}

export interface RunStartedPayload {
  conversationId: string;
  /** turn 锚 = user_input 事件 id;SSE 帧 messageId 字段沿用,值为 turnId。 */
  turnId: string;
  runId: string;
}

export interface RunEventPayload {
  conversationId: string;
  turnId: string;
  event: EnrichedEvent;
}

export interface CancelRunPayload {
  runId: string;
  conversationId: string;
  turnId: string;
  reason: string;
}

export interface RunCompletedPayload {
  conversationId: string;
  turnId: string;
  agentRunId: string;
}

export interface RunLifecycleStartedPayload {
  conversationId: string;
  runId: string;
  /** 子 agent run = 父 runId;主 run 无。 */
  parentRunId?: string;
}

export interface RunLifecycleEndedPayload {
  conversationId: string;
  runId: string;
  parentRunId?: string;
  status: 'completed' | 'failed' | 'cancelled';
  reason?: string;
}
