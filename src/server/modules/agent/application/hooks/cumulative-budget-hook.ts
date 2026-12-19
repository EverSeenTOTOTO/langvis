import { ToolIds } from '@/shared/constants';
import type { HookContext } from '@/server/modules/agent/domain/model/hook';
import { StopLoop, type Hook } from '@/server/modules/agent/domain/model/hook';
import type { RunEvent } from '@/shared/types/events';
import { estimateTokens } from '@/server/utils/estimateTokens';
import Logger from '@/server/utils/logger';
import { responseUser } from '@/server/modules/agent/domain/model/react-message';

const budgetMessage = (used: number, budget: number) =>
  `This turn exceeded its token budget (≈${used} / ${budget}). Stopping here — please rephrase or continue in a new turn.`;

// 累计 token 用量兜底（cost 闸）。阈值 guard.maxTokenUsage；pendingActions 由 loop 解析，此处直读。
// 用量记在作业级的用量池上:父 agent 与全部子 agent 共用一份,池空了任何一个 agent 的下一步都会被拦。
export class CumulativeBudgetHook implements Hook {
  readonly id = 'cumulative-budget';
  private readonly logger = Logger.child({ source: 'CumulativeBudgetHook' });

  async *review(ctx: HookContext): AsyncGenerator<RunEvent, void> {
    const guard = ctx.config.runtimeConfig.guard;
    if (!guard)
      return this.logger.debug(`skip (run ${ctx.runId}): guard config off`);
    const budget = guard.maxTokenUsage;
    // 成本口径 = 本 tick 实际发送给模型的视图。
    const consumed = (ctx.usagePool.consumed += estimateTokens([
      ...ctx.projected,
    ]));
    if (consumed <= budget)
      return this.logger.debug(
        `skip (run ${ctx.runId}): pool ${consumed} <= budget ${budget}`,
      );

    if (ctx.pendingActions?.some(a => a.tool === ToolIds.RESPONSE_USER)) {
      this.logger.info(
        `cumulative budget exceeded but model answered (run ${ctx.runId}): pool=${consumed}; letting through`,
      );
      return;
    }

    this.logger.warn(
      `cumulative budget exceeded (run ${ctx.runId}): pool=${consumed} > ${budget}; responding and breaking`,
    );
    yield* responseUser(ctx, budgetMessage(consumed, budget));
    throw new StopLoop(undefined, 'budget');
  }
}
