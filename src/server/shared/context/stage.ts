// 会话域上下文管理框架：Stage 接口作用于持久记忆（改动落库）。
// run 域窗口管理已迁 RunContextProjector（读时投影，append-only 日志）。

import type { StreamFrame, RunEvent } from '@/shared/types/events';
import type { ConversationEvent } from '@/shared/types/conversation-event';
import type { ContextConfig } from './fragment';

export type ContextPhase = 'activated' | 'turn-start' | 'turn-end';

/** 会话域目标：ConversationSession 的窄结构视图。stage 经 assembler 读事件镜像。 */
export interface ConvTarget {
  kind: 'conv';
  conversationId: string;
  /** 事件日志内存镜像(append-only);stage 追加产物(如 compact)自行落库。 */
  events: ConversationEvent[];
  /** 会话运行时配置的窄视图(结构化兼容各 BC 的完整 config,框架只关心 context 节)。 */
  runtimeConfig: { context?: ContextConfig; model?: { modelId?: string } };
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
    events: ConversationEvent[];
    /** 会话运行时配置的窄视图(结构化兼容各 BC 的完整 config,框架只关心 context 节)。 */
    runtimeConfig: { context?: ContextConfig; model?: { modelId?: string } };
    stages: StagePlan;
  },
  phase: 'activated' | 'turn-start' | 'turn-end',
): AsyncGenerator<StreamFrame | void, void> {
  const { stages, ...rest } = ctx;
  const events: (StreamFrame | void)[] = [];
  for await (const ev of runStagePlan(stages, phase, {
    kind: 'conv',
    ...rest,
  })) {
    // conv 域 stage 契约只产 StreamFrame;RunEvent 形态属 run 域,防御性丢弃
    if (ev && ev.type !== undefined && isStreamFrame(ev)) events.push(ev);
  }
  for (const ev of events) yield ev;
}

function isStreamFrame(ev: RunEvent | StreamFrame): ev is StreamFrame {
  return [
    'connected',
    'job',
    'run_events',
    'resync',
    'idle_close',
    'queued',
    'conversation_usage',
    'loop_usage',
  ].includes(ev.type);
}
