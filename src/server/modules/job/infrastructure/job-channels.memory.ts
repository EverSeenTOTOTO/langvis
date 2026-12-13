import type {
  ControlMessage,
  ControlReply,
  ConversationNotice,
  JobChannels,
} from '../domain/port/job-channels.port';

// 内存通道(单实例/单测):同进程直投,语义与 Redis 实现一致(不跨进程、不持久化)。
export class MemoryJobChannels implements JobChannels {
  private readonly conversationHandlers = new Map<
    string,
    Set<(notice: ConversationNotice) => void>
  >();
  private readonly controlHandlers = new Set<
    (message: ControlMessage) => void
  >();
  private readonly replies = new Map<string, (reply: ControlReply) => void>();
  private readonly anyHandlers = new Set<
    (conversationId: string, notice: ConversationNotice) => void
  >();

  async publishConversation(
    conversationId: string,
    notice: ConversationNotice,
  ): Promise<void> {
    for (const handler of this.conversationHandlers.get(conversationId) ?? []) {
      handler(notice);
    }
    for (const handler of this.anyHandlers) handler(conversationId, notice);
  }

  onConversation(
    conversationId: string,
    handler: (notice: ConversationNotice) => void,
  ): () => void {
    const set = this.conversationHandlers.get(conversationId) ?? new Set();
    set.add(handler);
    this.conversationHandlers.set(conversationId, set);
    return () => set.delete(handler);
  }

  onAnyConversation(
    handler: (conversationId: string, notice: ConversationNotice) => void,
  ): () => void {
    this.anyHandlers.add(handler);
    return () => this.anyHandlers.delete(handler);
  }

  async publishControl(jobId: string, message: ControlMessage): Promise<void> {
    for (const handler of this.controlHandlers) handler(message);
    void jobId;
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
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.replies.delete(message.replyTo);
        resolve(null);
      }, timeoutMs);
      this.replies.set(message.replyTo, reply => {
        clearTimeout(timer);
        resolve(reply);
      });
      void this.publishControl(jobId, message);
    });
  }

  async publishReply(replyTo: string, reply: ControlReply): Promise<void> {
    this.replies.get(replyTo)?.(reply);
  }
}
