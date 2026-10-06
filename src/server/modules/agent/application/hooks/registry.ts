import type { Hook } from '@/server/modules/agent/domain/model/hook';
import { CumulativeBudgetHook } from './cumulative-budget-hook';
import { StuckHook } from './stuck-hook';
import { MaxIterationsHook } from './max-iterations-hook';

// LoopGuard + run 增强（序即相位内执行序）。上下文管理已迁 RunContextProjector（读时投影），loop_usage 遥测由投影器出。
// 注册为 TRANSIENT providers，executor 经 ModuleRef 按次 resolve——每次新建实例，跨 tick 私有状态内聚实例字段。
export const HOOK_TYPES: (new (...args: any[]) => Hook)[] = [
  CumulativeBudgetHook,
  StuckHook,
  MaxIterationsHook,
];
