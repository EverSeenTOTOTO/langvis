import type { Hook } from '@/server/modules/agent/domain/model/hook';
import { CumulativeBudgetHook } from './cumulative-budget-hook';
import { StuckHook } from './stuck-hook';
import { MaxIterationsHook } from './max-iterations-hook';

// 守卫登记表:数组顺序即 review 顺序。
// 注册为 TRANSIENT providers，executor 经 ModuleRef 按次 resolve——每次新建实例，跨 tick 私有状态内聚实例字段。
export const HOOK_TYPES: (new (...args: any[]) => Hook)[] = [
  CumulativeBudgetHook,
  StuckHook,
  MaxIterationsHook,
];
