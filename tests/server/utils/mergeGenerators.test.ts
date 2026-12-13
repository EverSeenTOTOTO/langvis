import { describe, it, expect } from 'vitest';
import { mergeGenerators } from '@/server/utils/mergeGenerators';

function gen<T, R>(
  items: T[],
  ret: R,
  opts: { delay?: number; throwAt?: number; error?: Error } = {},
): AsyncGenerator<T, R> {
  return (async function* () {
    for (let i = 0; i < items.length; i++) {
      if (opts.delay) await new Promise(r => setTimeout(r, opts.delay));
      if (opts.throwAt === i) throw opts.error ?? new Error('boom');
      yield items[i]!;
    }
    return ret;
  })();
}

async function drain<T, R>(
  g: AsyncGenerator<T, R>,
): Promise<{ items: T[]; ret: R }> {
  const items: T[] = [];
  for (;;) {
    const r = await g.next();
    if (r.done) return { items, ret: r.value };
    items.push(r.value);
  }
}

describe('mergeGenerators —— 并发汇流内核', () => {
  it('跨流按到达交错、单流保序；结局按入参序经 yield* 返回值透出', async () => {
    // 用显式闸门固定到达序(B 全部产出后才放行 A),不依赖计时——负载下不抖。
    let releaseA!: () => void;
    const gateA = new Promise<void>(resolve => (releaseA = resolve));
    const streamA = (async function* () {
      await gateA;
      yield 'a1';
      yield 'a2';
      return 'A';
    })();
    const streamB = (async function* () {
      yield 'b1';
      yield 'b2';
      releaseA();
      return 'B';
    })();

    const merged = mergeGenerators([streamA, streamB]);

    const { items, ret } = await drain(merged);

    expect(items).toEqual(['b1', 'b2', 'a1', 'a2']); // 到达序交错，a/b 各自保序
    expect(ret).toEqual([
      { ok: true, value: 'A' },
      { ok: true, value: 'B' },
    ]);
  });

  it('单条流抛错不击垮汇流：其余流继续，错误进 outcomes（不抛）', async () => {
    const err = new Error('child-down');
    const merged = mergeGenerators([
      gen(['a1'], 'A', { throwAt: 0, error: err }),
      gen(['b1', 'b2'], 'B', { delay: 3 }),
    ]);

    const { items, ret } = await drain(merged);

    expect(items).toEqual(['b1', 'b2']);
    expect(ret).toEqual([
      { ok: false, error: err },
      { ok: true, value: 'B' },
    ]);
  });

  it('空入参 → 无产出，outcomes 为空数组', async () => {
    const { items, ret } = await drain(mergeGenerators([]));
    expect(items).toEqual([]);
    expect(ret).toEqual([]);
  });
});
