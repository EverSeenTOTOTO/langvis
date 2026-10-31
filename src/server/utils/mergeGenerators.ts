// 并发汇流多个 AsyncGenerator：任一产出即转发，全部结束后收尾。单流保序、跨流按到达交错。
// 单条流抛错不击垮汇流——结局（值/错误）按入参序记入 outcomes，经 `yield*` 返回值透出由调用方决策。
export type MergeOutcome<R> =
  | { ok: true; value: R }
  | { ok: false; error: unknown };

export async function* mergeGenerators<T, R = unknown>(
  gens: readonly AsyncGenerator<T, R>[],
): AsyncGenerator<T, MergeOutcome<R>[], void> {
  const queue: T[] = [];
  let wake: (() => void) | null = null;
  let active = gens.length;
  const outcomes: Array<MergeOutcome<R> | undefined> = new Array(gens.length);

  const tasks = gens.map(async (gen, idx) => {
    try {
      for (;;) {
        const r = await gen.next();
        if (r.done) {
          outcomes[idx] = { ok: true, value: r.value };
          break;
        }
        queue.push(r.value);
        wake?.();
        wake = null;
      }
    } catch (err) {
      outcomes[idx] = { ok: false, error: err };
    } finally {
      active -= 1;
      wake?.();
      wake = null;
    }
  });

  while (active > 0 || queue.length > 0) {
    if (queue.length === 0) {
      await new Promise<void>(resolve => {
        wake = resolve;
      });
    }
    while (queue.length > 0) yield queue.shift() as T;
  }

  await Promise.allSettled(tasks);
  return outcomes as MergeOutcome<R>[];
}
