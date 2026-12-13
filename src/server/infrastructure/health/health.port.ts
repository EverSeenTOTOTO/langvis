export const HEALTH_PORT = Symbol('HEALTH_PORT');

/** 就绪探针面:DB 与 Redis 均就绪才算 ok(控制器只经此端口取状态)。 */
export interface HealthPort {
  check(): Promise<{ ok: boolean; db: boolean; redis: boolean }>;
}
