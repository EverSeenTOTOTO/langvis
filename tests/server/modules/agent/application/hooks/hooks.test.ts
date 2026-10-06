import { describe, it, expect } from 'vitest';
import { HOOK_TYPES } from '@/server/modules/agent/application/hooks/registry';
import { CumulativeBudgetHook } from '@/server/modules/agent/application/hooks/cumulative-budget-hook';
import { StuckHook } from '@/server/modules/agent/application/hooks/stuck-hook';
import { MaxIterationsHook } from '@/server/modules/agent/application/hooks/max-iterations-hook';

describe('agent hook 清单（HOOK_TYPES 发现 + 直接构造即新实例）', () => {
  it('HOOK_TYPES 覆盖全部 hook（loop_usage 已由 RunContextProjector 承担）', () => {
    expect(HOOK_TYPES).toHaveLength(3);
    expect(HOOK_TYPES.some(T => T === CumulativeBudgetHook)).toBe(true);
    expect(HOOK_TYPES.some(T => T === StuckHook)).toBe(true);
    expect(HOOK_TYPES.some(T => T === MaxIterationsHook)).toBe(true);
  });

  it('直接构造即新实例——executor 的 ModuleRef 按次 resolve 同理（TRANSIENT）', () => {
    const a = new StuckHook();
    const b = new StuckHook();
    expect(a).not.toBe(b);
  });
});
