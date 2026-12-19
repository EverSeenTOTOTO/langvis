import { signals } from '@/server/shared/signal';

// 可观测性的全局开关按用户缓存：读路径是同步的（信号处理器里没有 await 的余地），缺省按开着处理并异步补缓存。
const cache = new Map<string, boolean>();
const pending = new Set<string>();
let loader: ((userId: string) => Promise<boolean>) | null = null;

/** 记录器在启动时装上读取方式（查用户设置）；缓存只在这里，设置更新经信号失效。 */
export function setObservabilityFlagLoader(
  fn: (userId: string) => Promise<boolean>,
): void {
  loader = fn;
}

/** 同步读：没缓存过就按开着处理，同时异步补缓存；没有用户上下文（后台工作）一律按开着。 */
export function observabilityEnabled(userId?: string | null): boolean {
  if (!userId) return true;
  const cached = cache.get(userId);
  if (cached !== undefined) return cached;
  if (loader && !pending.has(userId)) {
    pending.add(userId);
    void loader(userId)
      .then(value => cache.set(userId, value))
      .catch(() => undefined)
      .finally(() => pending.delete(userId));
  }
  return true;
}

/** 异步读（运行开始时）：以设置里的值为准并写缓存。 */
export async function loadObservabilityFlag(userId: string): Promise<boolean> {
  if (!loader) return true;
  const value = await loader(userId).catch(() => true);
  cache.set(userId, value);
  return value;
}

signals.on('settings.updated', ({ userId }) => cache.delete(userId));
