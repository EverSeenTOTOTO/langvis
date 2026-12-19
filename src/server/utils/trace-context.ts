import { AsyncLocalStorage } from 'async_hooks';
import { generateId } from '@/shared/utils';

export interface TraceStore {
  /** 追踪标识：每个前端请求一个（沿用入站 x-request-id 或生成），响应头带回；作业行携带它跨实例接链。 */
  traceId: string;
  userId?: string;
  /** agent run id（executor 经 bindRun 绑定）——关联 loop/hook/LLM 调用日志到一次 run。 */
  runId?: string;
  /** 会话 id（conv 命令绑定）——关联 turn/transform/agent 日志到一次会话。 */
  conversationId?: string;
  /** 请求触碰到的轮次与作业（job 控制器 / streamer 绑定）——请求结束时有其一才落 request_traces。 */
  turnId?: string;
  jobId?: string;
  // 每请求会话校验记忆化（AuthService 读写）：同 cookie 在单请求内只打一次 DB。 生命周期 = 请求，登出/换号即刻生效；无请求上下文（WS/后台事件）时缺席。
  authMemo?: { cookie: string; data: unknown };
}

/** 复制当前 store 再打补丁，不改写当前 store——子运行必须走这条路，update() 会污染父的 runId。 */
export const forkTraceStore = (patch: Partial<TraceStore>): TraceStore => ({
  ...(TraceContext.get() ?? { traceId: generateId('bg') }),
  ...patch,
});

class TraceContextHolder {
  private als = new AsyncLocalStorage<TraceStore>();

  get(): TraceStore | undefined {
    return this.als.getStore();
  }

  getOrFail(): TraceStore {
    const store = this.als.getStore();
    if (!store) throw new Error('TraceContext not initialized');
    return store;
  }

  run<T>(store: TraceStore, fn: () => T): T {
    return this.als.run(store, fn);
  }

  /** 没有请求上下文的后台工作（调度器、看门狗）这样进入：自生成追踪标识，日志不缺字段。 */
  runBackground<T>(fn: () => T): T {
    return this.als.run({ traceId: generateId('bg') }, fn);
  }

  update(partial: Partial<TraceStore>): void {
    const store = this.als.getStore();
    if (!store) {
      throw new Error('TraceContext not initialized');
    }
    Object.assign(store, partial);
  }

  /** 把异步生成器绑到运行自己的 store 分支：ALS 不跨 yield，生成器体在调用方 next() 的上下文里恢复， */
  /** 所以每次 next() / return() / throw() 都重新进入分支——运行内的 await 链由此继承正确的 runId。 */
  bindRun<T>(runId: string, gen: AsyncGenerator<T>): AsyncGenerator<T> {
    const store = forkTraceStore({ runId });
    const within = <R>(fn: () => Promise<R>): Promise<R> =>
      this.als.run(store, fn);
    const bound: AsyncGenerator<T> = {
      next: (...args: [] | [any]) => within(() => gen.next(...args)),
      return: value => within(() => gen.return(value)),
      throw: error => within(() => gen.throw(error)),
      [Symbol.asyncIterator]() {
        return this;
      },
      async [Symbol.asyncDispose]() {
        await within(() => gen.return(undefined));
      },
    };
    return bound;
  }
}

export const TraceContext = new TraceContextHolder();
