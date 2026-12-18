import type { JobTerminalStatus } from '@/shared/types/job';
import type { StreamFrame } from '@/shared/types/events';

// 会话级通知(观众连接消费;跨实例经会话通道广播)。
export type ConversationNotice =
  | { kind: 'job_started'; jobId: string; turnId: string; attempt: number }
  | {
      kind: 'job_ended';
      jobId: string;
      turnId: string;
      status: JobTerminalStatus;
    }
  | { kind: 'queued'; turnId: string; content: string }
  | { kind: 'frame'; frame: StreamFrame }
  | { kind: 'cleanup_background' };

// 控制消息(发往持有该作业的实例;带 replyTo 的需应答)。
export type ControlMessage =
  | { kind: 'cancel'; jobId: string; reason: string }
  | {
      kind: 'input';
      jobId: string;
      data: unknown;
      action: 'submit' | 'cancel';
      /** 子 agent 上报的请求 id；作业自己的提问没有。 */
      requestId?: string;
      replyTo: string;
    }
  | {
      kind: 'input_status';
      jobId: string;
      requestId?: string;
      replyTo: string;
    };

export type ControlReply = { ok: true; result: unknown } | { ok: false };

export type ConversationNoticeHandler = (notice: ConversationNotice) => void;
export type ControlHandler = (message: ControlMessage) => void;

// 跨实例通道:单实例用内存实现,多实例用 Redis pub/sub。
export interface JobChannels {
  publishConversation(
    conversationId: string,
    notice: ConversationNotice,
  ): Promise<void>;

  /** 订阅某会话的通知(本实例)。返回退订函数。 */
  onConversation(
    conversationId: string,
    handler: ConversationNoticeHandler,
  ): () => void;

  /** 订阅全部会话的通知(模块级横切处理,如后台任务清理)。返回退订函数。 */
  onAnyConversation(
    handler: (conversationId: string, notice: ConversationNotice) => void,
  ): () => void;

  publishControl(jobId: string, message: ControlMessage): Promise<void>;

  /** 订阅发往本实例持有作业的控制消息。返回退订函数。 */
  onControl(handler: ControlHandler): () => void;

  /** 请求/应答:发布控制消息并等待 replyTo 应答;超时或无人持有 → null。 */
  requestControl(
    jobId: string,
    message: ControlMessage,
    timeoutMs: number,
  ): Promise<unknown>;

  publishReply(replyTo: string, reply: ControlReply): Promise<void>;
}
