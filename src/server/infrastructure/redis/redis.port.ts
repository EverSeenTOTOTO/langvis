import type { Redis } from 'ioredis';

export const REDIS_PORT = Symbol('REDIS_PORT');

/** Redis 能力面:共享命令连接 + 按需开的独立连接(阻塞读/pub/sub 各需独占一条)。 */
export interface RedisPort {
  /** 共享命令连接——仅非阻塞命令(XADD/XRANGE/EXPIRE/PUBLISH)。 */
  readonly command: Redis;
  /** 开一条独立只读连接(阻塞 XREAD 用,不设单请求重试上限);调用方负责 quit。 */
  openReadConnection(): Redis;
  /** 开一条独立 pub/sub 连接;调用方负责 quit。 */
  openPubSubConnection(): Redis;
}
