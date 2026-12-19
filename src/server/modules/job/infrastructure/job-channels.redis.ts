import { Inject, OnApplicationShutdown } from '@nestjs/common';
import type { Redis } from 'ioredis';
import { REDIS_PORT } from '@/server/infrastructure/redis/redis.port';
import type { RedisPort } from '@/server/infrastructure/redis/redis.port';
import type {
  ControlMessage,
  ControlReply,
  ConversationNotice,
  JobChannels,
} from '../domain/port/job-channels.port';
import Logger from '@/server/utils/logger';
import { jobPolicy } from '../domain/job-policy';

const CONV_PATTERN = 'conv:*:jobs';
const CONTROL_PATTERN = 'job:*:control';

const convChannel = (conversationId: string) => `conv:${conversationId}:jobs`;
const controlChannel = (jobId: string) => `job:${jobId}:control`;

// Redis pub/sub 通道:会话通知广播给所有实例的观众连接;控制消息发往持有作业的实例(请求/应答走一次性 reply 通道)。
export class RedisJobChannels implements JobChannels, OnApplicationShutdown {
  private readonly logger = Logger.child({ source: 'RedisJobChannels' });
  private readonly subscriber: Redis;
  private readonly conversationHandlers = new Map<
    string,
    Set<(notice: ConversationNotice) => void>
  >();
  private readonly controlHandlers = new Set<
    (message: ControlMessage) => void
  >();
  private readonly anyHandlers = new Set<
    (conversationId: string, notice: ConversationNotice) => void
  >();

  constructor(@Inject(REDIS_PORT) private readonly redis: RedisPort) {
    this.subscriber = this.redis.openPubSubConnection();
    this.subscriber.on('error', err =>
      this.logger.warn(`Redis pub/sub error: ${err.message}`),
    );
    this.subscriber.on('pmessage', (_pattern, channel, message) =>
      this.dispatch(channel, message),
    );
    // 共享连接关闭了离线排队:订阅须等连接就绪(重连后 ioredis 自动恢复订阅)。
    this.subscriber.once('ready', () => {
      this.subscriber.psubscribe(CONV_PATTERN, CONTROL_PATTERN);
      this.logger.info('Redis pub/sub subscribed');
    });
  }

  private dispatch(channel: string, message: string): void {
    try {
      if (channel.startsWith('conv:')) {
        const conversationId = channel.slice('conv:'.length, -':jobs'.length);
        const notice = JSON.parse(message) as ConversationNotice;
        const handlers = [
          ...(this.conversationHandlers.get(conversationId) ?? []),
          ...[...this.anyHandlers].map(
            h => (n: ConversationNotice) => h(conversationId, n),
          ),
        ];
        for (const handler of handlers) {
          try {
            handler(notice);
          } catch (err) {
            this.logger.warn(`conversation notice handler failed: ${err}`);
          }
        }
      } else if (channel.startsWith('job:')) {
        const control = JSON.parse(message) as ControlMessage;
        for (const handler of this.controlHandlers) {
          try {
            handler(control);
          } catch (err) {
            this.logger.warn(`control handler failed: ${err}`);
          }
        }
      }
    } catch (err) {
      this.logger.warn(`malformed channel message on ${channel}: ${err}`);
    }
  }

  async publishConversation(
    conversationId: string,
    notice: ConversationNotice,
  ): Promise<void> {
    await this.redis.command.publish(
      convChannel(conversationId),
      JSON.stringify(notice),
    );
  }

  onConversation(
    conversationId: string,
    handler: (notice: ConversationNotice) => void,
  ): () => void {
    const set = this.conversationHandlers.get(conversationId) ?? new Set();
    set.add(handler);
    this.conversationHandlers.set(conversationId, set);
    return () => {
      set.delete(handler);
      if (set.size === 0) this.conversationHandlers.delete(conversationId);
    };
  }

  onAnyConversation(
    handler: (conversationId: string, notice: ConversationNotice) => void,
  ): () => void {
    this.anyHandlers.add(handler);
    return () => this.anyHandlers.delete(handler);
  }

  async publishControl(jobId: string, message: ControlMessage): Promise<void> {
    await this.redis.command.publish(
      controlChannel(jobId),
      JSON.stringify(message),
    );
  }

  onControl(handler: (message: ControlMessage) => void): () => void {
    this.controlHandlers.add(handler);
    return () => this.controlHandlers.delete(handler);
  }

  async requestControl(
    jobId: string,
    message: ControlMessage,
    timeoutMs: number,
  ): Promise<unknown> {
    if (!('replyTo' in message)) {
      await this.publishControl(jobId, message);
      return null;
    }
    // 每次请求独占一条订阅连接(HITL 低频;与共享订阅连接的模式订阅互不干扰)。
    const conn = this.redis.openPubSubConnection();
    try {
      await new Promise<void>((resolve, reject) => {
        conn.once('ready', resolve);
        conn.once('error', reject);
        setTimeout(
          () => reject(new Error('reply connection not ready')),
          jobPolicy.channelsReadyTimeoutMs,
        ).unref();
      });
      return await new Promise<unknown>(resolve => {
        const timer = setTimeout(() => resolve(null), timeoutMs);
        conn.on('message', (_channel, reply) => {
          clearTimeout(timer);
          try {
            resolve(JSON.parse(reply) as ControlReply);
          } catch {
            resolve(null);
          }
        });
        void conn
          .subscribe(message.replyTo)
          .then(() => this.publishControl(jobId, message))
          .catch(err => {
            clearTimeout(timer);
            this.logger.warn(`control request publish failed: ${err}`);
            resolve(null);
          });
      });
    } finally {
      conn.disconnect();
    }
  }

  async publishReply(replyTo: string, reply: ControlReply): Promise<void> {
    await this.redis.command.publish(replyTo, JSON.stringify(reply));
  }

  onApplicationShutdown(): void {
    this.subscriber.disconnect();
  }
}
