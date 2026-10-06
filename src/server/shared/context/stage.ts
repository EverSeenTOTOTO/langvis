// 会话域上下文管理框架：Stage 接口作用于持久记忆（改动落库）。
// run 域窗口管理已迁 RunContextProjector（读时投影，append-only 日志）。

import type {
  StreamFrame,
  RunEvent,
  EnrichedEvent,
} from '@/shared/types/events';
import type { Message } from '@/shared/types/entities';
import type { ContextConfig } from './fragment';

export type ContextPhase = 'activated' | 'turn-start' | 'turn-end';

/** turn-end per-call run 语境（不入 ctx，多 run 并发会互相覆盖）。 */
export interface RunCtx {
  messageId: string;
  runId: string;
}

/** 会话域目标：ConversationSession 的窄结构视图（持久记忆，改动落库）。 */
export interface ConvTarget {
  kind: 'conv';
  conversationId: string;
  /** 会话消息（持久），stage 原地修改并自行落库。 */
  messages: Message[];
  /** 会话运行时配置的窄视图(结构化兼容各 BC 的完整 config,框架只关心 context 节)。 */
  runtimeConfig: { context?: ContextConfig; model?: { modelId?: string } };
  /** 本 run 的累积事件流（turn-end 烘过程摘要用）。 */
  getRunEvents(messageId: string): readonly EnrichedEvent[] | undefined;
  /** turn-end 透传；其余相位 undefined。 */
  runCtx?: RunCtx;
}

export type StageTarget = ConvTarget;

export type StageEvent = RunEvent | StreamFrame | void;

export interface ContextStage {
  readonly id: string;
  /** 一个 stage 可注册在多个相位（如 usage @ activated + turn-end）。 */
  readonly phase: ContextPhase | readonly ContextPhase[];
  apply(target: StageTarget): AsyncGenerator<StageEvent, void>;
}

const PHASES: readonly ContextPhase[] = ['activated', 'turn-start', 'turn-end'];

export class StagePlan {
  private readonly byPhase: Readonly<
    Record<ContextPhase, readonly ContextStage[]>
  >;

  constructor(stages: readonly ContextStage[] = []) {
    const inPhase = (s: ContextStage, p: ContextPhase) =>
      Array.isArray(s.phase) ? s.phase.includes(p) : s.phase === p;
    this.byPhase = Object.fromEntries(
      PHASES.map(p => [p, stages.filter(s => inPhase(s, p))]),
    ) as unknown as Record<ContextPhase, readonly ContextStage[]>;
  }

  forPhase(phase: ContextPhase): readonly ContextStage[] {
    return this.byPhase[phase];
  }
}

/** 按相位跑 stage（注册序）。 */
export async function* runStagePlan(
  plan: StagePlan,
  phase: ContextPhase,
  target: StageTarget,
): AsyncGenerator<StageEvent, void> {
  for (const stage of plan.forPhase(phase)) {
    yield* stage.apply(target);
  }
}

/** 会话域便捷入口：把 ConversationContext 适配为 ConvTarget 跑指定相位。 */
export async function* convStages(
  ctx: {
    conversationId: string;
    messages: Message[];
    /** 会话运行时配置的窄视图(结构化兼容各 BC 的完整 config,框架只关心 context 节)。 */
    runtimeConfig: { context?: ContextConfig; model?: { modelId?: string } };
    stages: StagePlan;
    getRunEvents(messageId: string): readonly EnrichedEvent[] | undefined;
  },
  phase: 'activated' | 'turn-start' | 'turn-end',
  runCtx?: RunCtx,
): AsyncGenerator<StreamFrame | void, void> {
  const { stages, getRunEvents, ...rest } = ctx;
  const events: (StreamFrame | void)[] = [];
  for await (const ev of runStagePlan(stages, phase, {
    kind: 'conv',
    ...rest,
    getRunEvents,
    runCtx,
  })) {
    // conv 域 stage 契约只产 StreamFrame;RunEvent 形态属 run 域,防御性丢弃
    if (ev && ev.type !== undefined && isStreamFrame(ev)) events.push(ev);
  }
  for (const ev of events) yield ev;
}

function isStreamFrame(ev: RunEvent | StreamFrame): ev is StreamFrame {
  return [
    'connected',
    'session_replaced',
    'run_events',
    'run_view',
    'queued',
    'conversation_usage',
    'loop_usage',
  ].includes(ev.type);
}
