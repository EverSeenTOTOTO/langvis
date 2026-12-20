import { describe, expect, it } from 'vitest';
import { forkTraceStore, TraceContext } from '@/server/utils/trace-context';

// bindRun 的不变量：子运行在自己的 store 分支里跑，父的 store 不被改写——每次 next() 都重新进入分支。
const gen = (
  label: string,
  body: () => Promise<void> = () => Promise.resolve(),
) =>
  (async function* () {
    yield `${label}:${TraceContext.get()?.runId}`;
    await body();
    yield `${label}:${TraceContext.get()?.traceId}`;
  })();

describe('TraceContext.bindRun', () => {
  it('生成器内看到自己的 runId，外面还是父的；traceId 等其余字段复制', async () => {
    await TraceContext.run(
      { traceId: 'req_1', runId: 'run_parent' },
      async () => {
        const child = TraceContext.bindRun('run_child', gen('child'));
        const seen: string[] = [];
        for await (const v of child) {
          seen.push(`outer:${TraceContext.get()?.runId}`, v);
        }
        expect(seen).toEqual([
          'outer:run_parent',
          'child:run_child',
          'outer:run_parent',
          'child:req_1',
        ]);
        expect(TraceContext.get()).toMatchObject({ runId: 'run_parent' });
      },
    );
  });

  it('两个子运行交替推进各自看到自己的 runId', async () => {
    await TraceContext.run(
      { traceId: 'req_2', runId: 'run_parent' },
      async () => {
        const a = TraceContext.bindRun('run_a', gen('a'));
        const b = TraceContext.bindRun('run_b', gen('b'));
        const seen = [
          (await a.next()).value,
          (await b.next()).value,
          (await a.next()).value,
          (await b.next()).value,
        ];
        expect(seen).toEqual(['a:run_a', 'b:run_b', 'a:req_2', 'b:req_2']);
        expect(TraceContext.get()?.runId).toBe('run_parent');
      },
    );
  });

  it('return / throw 也经分支进入：提前收尾后生成器看到的是自己的 runId', async () => {
    await TraceContext.run(
      { traceId: 'req_3', runId: 'run_parent' },
      async () => {
        const finallySaw: string[] = [];
        const child = TraceContext.bindRun(
          'run_child',
          (async function* () {
            try {
              yield 'first';
            } finally {
              finallySaw.push(TraceContext.get()?.runId ?? 'none');
            }
          })(),
        );
        await child.next();
        await child.return(undefined);
        expect(finallySaw).toEqual(['run_child']);
      },
    );
  });

  it('forkTraceStore 复制当前 store 再打补丁，当前 store 不动；没有上下文时自生成追踪标识', () => {
    TraceContext.run(
      { traceId: 'req_4', runId: 'run_parent', userId: 'u1' },
      () => {
        const forked = forkTraceStore({ runId: 'run_child' });
        expect(forked).toEqual({
          traceId: 'req_4',
          runId: 'run_child',
          userId: 'u1',
        });
        expect(TraceContext.get()?.runId).toBe('run_parent');
      },
    );
    const orphan = forkTraceStore({ runId: 'run_x' });
    expect(orphan.traceId).toMatch(/^bg_/);
  });
});
