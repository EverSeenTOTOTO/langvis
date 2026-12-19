import type { HookContext } from '@/server/modules/agent/domain/model/hook';
import { StopLoop, type Hook } from '@/server/modules/agent/domain/model/hook';
import type { RunEvent } from '@/shared/types/events';
import Logger from '@/server/utils/logger';
import { responseUser } from '@/server/modules/agent/domain/model/react-message';
import { ToolIds } from '@/shared/constants';

const ITER_CAP_MESSAGE =
  'This turn reached its iteration limit without finishing. Stopping here — please continue in a new turn if needed.';

// 迭代上限兜底（length 闸）。阈值取自 guard.maxIterations（生产默认 1000，eval 调小）。
// 只数非终态步：模型已经在回答（response_user）的那一 tick 放行，不把最终回答拦在门外。
export class MaxIterationsHook implements Hook {
  readonly id = 'max-iterations';
  private readonly logger = Logger.child({ source: 'MaxIterationsHook' });
  private ticks = 0;

  async *review(ctx: HookContext): AsyncGenerator<RunEvent, void> {
    const guard = ctx.config.runtimeConfig.guard;
    if (!guard)
      return this.logger.debug(`skip (run ${ctx.runId}): guard config off`);
    if (ctx.pendingActions?.some(a => a.tool === ToolIds.RESPONSE_USER))
      return this.logger.debug(
        `skip (run ${ctx.runId}): terminal response_user tick`,
      );
    this.ticks++;
    if (this.ticks < guard.maxIterations)
      return this.logger.debug(
        `skip (run ${ctx.runId}): tick ${this.ticks} < cap ${guard.maxIterations}`,
      );

    this.logger.warn(
      `iteration cap reached (run ${ctx.runId}): ${this.ticks} >= ${guard.maxIterations}`,
    );
    yield* responseUser(ctx, ITER_CAP_MESSAGE);
    throw new StopLoop(undefined, 'iterations');
  }
}
