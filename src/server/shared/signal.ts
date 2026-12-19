import { EventEmitter } from 'node:events';
import type { HttpRequestTrace } from '@/shared/types/observability';

/** 进程内信号表(CQRS 总线退场后跨模块的解耦信号;键=事件名)。 */
export interface SignalMap {
  /** 新的待认领作业入队(载荷=conversationId)——调度器立即尝试认领。 */
  'jobs.pending': string;
  /** 会话被截断(rewind/truncate)——各实例清理该会话的后台任务并通知兄弟实例。 */
  'conversation.truncated': string;
  /** 请求结束——可观测性模块消费它做访问计数与 request_traces。 */
  'http.response': HttpRequestTrace;
  /** 用户设置更新——按 userId 失效各处的设置缓存。 */
  'settings.updated': { userId: string };
}

// 轻量类型化信号:同进程、即发即忘(不替代跨实例通道,后者走 Redis)。
class TypedSignal {
  private readonly emitter = new EventEmitter();

  emit<K extends keyof SignalMap>(name: K, payload: SignalMap[K]): void {
    this.emitter.emit(name, payload);
  }

  on<K extends keyof SignalMap>(
    name: K,
    listener: (payload: SignalMap[K]) => void,
  ): () => void {
    this.emitter.on(name, listener);
    return () => this.emitter.off(name, listener);
  }
}

export const signals = new TypedSignal();
