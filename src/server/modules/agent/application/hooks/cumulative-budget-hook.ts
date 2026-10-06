import { ToolIds } from '@/shared/constants';
import type { HookContext } from '@/server/modules/agent/domain/model/hook';
import {
  StopLoop,
  type Hook,
  type HookPhase,
} from '@/server/modules/agent/domain/model/hook';
import type { RunEvent } from '@/shared/types/events';
import { estimateTokens } from '@/server/utils/estimateTokens';
import Logger from '@/server/utils/logger';
import { responseUser } from '@/server/modules/agent/domain/model/react-message';

const budgetMessage = (used: number, budget: number) =>
  `This turn exceeded its token budget (≈${used} / ${budget}). Stopping here — please rephrase or continue in a new turn.`;

// 累计 token 用量兜底（cost 闸）。阈值 guard.maxTokenUsage；pendingActions 由 loop 解析，此处直读。
export class CumulativeBudgetHook implements Hook {
  readonly id = 'cumulative-budget';
  readonly phase: HookPhase = 'pre-action';
  private readonly logger = Logger.child({ source: 'CumulativeBudgetHook' });
  private consumed = 0;

  async *apply(ctx: HookContext): AsyncGenerator<RunEvent, void> {
    const guard = ctx.config.runtimeConfig.guard;
    if (!guard)
      return this.logger.debug(`skip (run ${ctx.runId}): guard config off`);
    const budget = guard.maxTokenUsage;
    // 成本口径 = 本 tick 实际发送的投影视图（pre-llm 已投影；无投影回落日志全量）。
    this.consumed += estimateTokens(ctx.projected ?? ctx.messages);
    if (this.consumed <= budget)
      return this.logger.debug(
        `skip (run ${ctx.runId}): consumed ${this.consumed} <= budget ${budget}`,
      );

    if (ctx.pendingActions?.some(a => a.tool === ToolIds.RESPONSE_USER)) {
      this.logger.info(
        `cumulative budget exceeded but model answered (run ${ctx.runId}): consumed=${this.consumed}; letting through`,
      );
      return;
    }

    this.logger.warn(
      `cumulative budget exceeded (run ${ctx.runId}): consumed=${this.consumed} > ${budget}; responding and breaking`,
    );
    yield {
      type: 'hook',
      hookId: this.id,
      summary: `cumulative budget exceeded (consumed=${this.consumed} > ${budget})`,
    };
    yield* responseUser(ctx, budgetMessage(this.consumed, budget));
    throw new StopLoop();
  }
}
