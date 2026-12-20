import { EventEmitter } from 'node:events';
import type {
  ErrScope,
  HttpRequestTrace,
  LlmCallRecord,
  SlowQuerySignal,
} from '@/shared/types/observability';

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
  /** 一次对服务商的调用结束（LlmProvider 发）——归属由记录器按 TraceContext 补。 */
  'llm.call': LlmCallRecord;
  /** 慢查询（TypeORM 日志器发）。 */
  'db.slowQuery': SlowQuerySignal;
  /** HITL 提交（引擎发）：目标 run 与提交人——挂到 ask_user 的调用行上。 */
  'hitl.submitted': {
    runId: string;
    userId: string | null;
    action: 'submit' | 'cancel';
  };
  /** 看门狗收回租约：运行记录要收尾，健康快照记时间。 */
  'job.reclaimed': { jobId: string; status: string };
  /** 作业到达终态（运行器发）：健康快照按状态计数。 */
  'job.ended': { jobId: string; status: string };
  /** 一条失败日志写出（recordErr 发）——记录器据此核对「每个失败节点都有日志」。 */
  'log.failure': {
    scope: ErrScope;
    level: 'error' | 'warn';
    runId: string | null;
    callId: string | null;
  };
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
