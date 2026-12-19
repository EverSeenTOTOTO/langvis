/** 可观测性的进程内信号载荷（signals 总线）：发信号的一方不能 import observability 模块，只共享类型。 */

/** 请求结束时由 RequestIdMiddleware 发出（'http.response'）——访问计数与 request_traces 的来源。 */
export interface HttpRequestTrace {
  traceId: string;
  userId: string | null;
  method: string;
  /** 路由模板，如 `POST /api/chat/start/:conversationId`；没匹配到路由时退化为去掉查询串的路径。 */
  route: string;
  /** 原始路径（含查询串）。 */
  path: string;
  /** sse = 事件流连接，durationMs 是连接存活时长。 */
  mode: 'http' | 'sse';
  statusCode: number | null;
  startedAt: Date;
  durationMs: number;
  conversationId: string | null;
  turnId: string | null;
  jobId: string | null;
  userAgent: string | null;
  /** 未捕获异常的消息（errorHandler 写进 res.locals）。 */
  error: string | null;
}
