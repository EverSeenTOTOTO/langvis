import { ToolIds } from '@/shared/constants';
import type { HookContext } from '@/server/modules/agent/domain/model/hook';
import { StopLoop, type Hook } from '@/server/modules/agent/domain/model/hook';
import type { RunEvent } from '@/shared/types/events';
import Logger from '@/server/utils/logger';
import { responseUser } from '@/server/modules/agent/domain/model/react-message';

const STUCK_MESSAGE =
  'I seem to be stuck repeating the same step without making progress. Stopping here — please rephrase or give me more to go on.';

// 卡死兜底：比对本 tick 动作签名（tool+input）与已见集，新签名清零 streak，重复则 ++，达 guard.stuckThreshold 判卡死。
// review 在 response_user 终态 tick 也跑，先放行；parse 失败不 review（loop 直接进下一轮）。
export class StuckHook implements Hook {
  readonly id = 'stuck';
  private readonly logger = Logger.child({ source: 'StuckHook' });
  private readonly seen = new Set<string>();
  private streak = 0;

  async *review(ctx: HookContext): AsyncGenerator<RunEvent, void> {
    const guard = ctx.config.runtimeConfig.guard;
    if (!guard)
      return this.logger.debug(`skip (run ${ctx.runId}): guard config off`);

    const actions = ctx.pendingActions;
    if (!actions?.length)
      return this.logger.debug(`skip (run ${ctx.runId}): no pending action`);
    if (actions.some(a => a.tool === ToolIds.RESPONSE_USER))
      return this.logger.debug(
        `skip (run ${ctx.runId}): terminal response_user tick`,
      );
    // 多动作批取联合签名：整批完全相同才算重复（多块响应可含不同工具组合）
    const sig = actions
      .map(a => `${a.tool}:${JSON.stringify(a.input)}`)
      .join('|');

    if (this.seen.has(sig)) this.streak++;
    else {
      this.seen.add(sig);
      this.streak = 0;
    }
    if (this.streak < guard.stuckThreshold)
      return this.logger.debug(
        `skip (run ${ctx.runId}): streak ${this.streak} < threshold ${guard.stuckThreshold} (${actions[0]!.tool})`,
      );

    this.logger.warn(
      `stuck (run ${ctx.runId}): ${this.streak} consecutive no-progress ticks (last sig=${sig})`,
    );
    yield* responseUser(ctx, STUCK_MESSAGE);
    throw new StopLoop(undefined, 'stuck');
  }
}
