import type { LlmMessage } from '@/shared/types/entities';
import type { ConversationEvent } from '@/shared/types/conversation-event';
import type { RunEvent } from '@/shared/types/events';
import type { GuardGate } from '@/shared/types/observability';
import type { RunConfigVO } from './run-config.vo';

// Loop 流控：守卫经 throw sentinel 表态，loop 在 tick 外层 catch。StopLoop 退出，ContinueTick 丢弃本 tick。
// gate 是哪道闸（budget / stuck / iterations）——运行记录据此标代答的来源；非守卫的 StopLoop（溢出）不带。
export class LoopSignal extends Error {
  constructor(
    message: string,
    readonly gate?: GuardGate,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class StopLoop extends LoopSignal {
  constructor(reason?: string, gate?: GuardGate) {
    super(reason ?? 'stop loop', gate);
  }
}

export class ContinueTick extends LoopSignal {
  constructor(reason?: string, gate?: GuardGate) {
    super(reason ?? 'continue to next tick', gate);
  }
}

/** 用量池:一个作业里父 agent 与全部子 agent 共同消耗的累计用量——用量闸判的就是它(基线 tools §4.8)。 */
export interface UsagePool {
  consumed: number;
}

/** hook 上下文窄视图(AgentRunContext 结构化兼容)——断与 run 上下文的类型环。 */
export interface HookContext {
  readonly runId: string;
  /** 作业级用量池:顶层 run 由执行器新建,子 agent 经启动参数继承父的。 */
  readonly usagePool: UsagePool;
  /** 日志镜像：守卫经 appendRow 追加行（如到点的说明性回答），与 loop 同一写入面。 */
  readonly log: ConversationEvent[];
  readonly config: RunConfigVO;
  /** 本 tick 实际发送给模型的视图；成本类守卫按此估算真实发送量。 */
  readonly projected: readonly LlmMessage[];
  /** 本 tick 解析出的动作（loop 已权威解析）；守卫据此拦截。 */
  readonly pendingActions?: readonly {
    tool: string;
    input: Record<string, unknown>;
  }[];
}

/** 守卫：主循环唯一的动作拦截点——每个 tick 解析出动作之后、执行之前 review 一次。新机制要拦动作就实现它并登记进 HOOK_TYPES。 */
export interface Hook {
  readonly id: string;
  review: (ctx: HookContext) => AsyncGenerator<RunEvent, void>;
}

/** 一组守卫，按登记顺序逐个 review。 */
export class LoopGuards {
  constructor(private readonly hooks: readonly Hook[] = []) {}

  async *review(ctx: HookContext): AsyncGenerator<RunEvent, void> {
    for (const hook of this.hooks) yield* hook.review(ctx);
  }
}
