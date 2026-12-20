/** 可观测性的进程内信号载荷与记录形状（signals 总线 + 六张记录表）：发信号的一方只共享类型，不 import 模块。 */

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

/** LlmProvider 每次对服务商的调用结束时发出（'llm.call'）——归属由记录器按 TraceContext 补。 */
export interface LlmCallRecord {
  kind: ModelCallKind;
  providerId: string;
  modelId: string;
  responseId: string | null;
  finishReason: string | null;
  /** 透明重试次数 + 1。 */
  attempts: number;
  promptTokens: number | null;
  completionTokens: number | null;
  cachedTokens: number | null;
  estPromptTokens: number | null;
  estCompletionTokens: number | null;
  ttftMs: number | null;
  durationMs: number;
  status: 'ok' | 'error';
  errorCode: string | null;
  /** 非文本调用的计量：texts / chars / audioSeconds。 */
  units: Record<string, number> | null;
}

/** 慢查询（TypeORM 日志器发出，'db.slowQuery'）：语句已去掉字面量并截断。 */
export interface SlowQuerySignal {
  ms: number;
  sql: string;
}

/** 失败节点所在的层——与链路上的节点一一对应，查日志时按它定位是哪一层出的错。 */
export type ErrScope =
  | 'run'
  | 'tool'
  | 'parse'
  | 'model'
  | 'job'
  | 'http'
  | 'record'
  | 'system';

/** 错误归一化后的形态（recordErr 写进日志、读接口原样带回）。 */
export interface ErrRecord {
  name: string;
  message: string;
  code: string | null;
  /** 服务商错误的 HTTP 状态；没有就空。 */
  status: number | null;
  /** 服务商回的错误体（OpenAI SDK 的 APIError.error）；没有就空。 */
  details: Record<string, unknown> | null;
  /** 截到上限的堆栈；没有堆栈就空。 */
  stack: string | null;
  cause: { name: string; message: string } | null;
}

export type ConversationSource = 'cli' | 'web' | 'email';
export type WorkdirType = 'repo' | 'archive' | 'temp' | 'other';
export type RunStatus =
  | 'running'
  | 'completed'
  | 'guard_answered'
  | 'cancelled'
  | 'failed'
  | 'interrupted';
export type UsageSource = 'provider' | 'estimate' | 'mixed' | 'none';
export type ModelCallKind =
  | 'chat'
  | 'compaction'
  | 'embedding'
  | 'metadata'
  | 'tts'
  | 'stt';
export type ToolFailureCategory =
  | 'invalid_input'
  | 'execution'
  | 'timeout'
  | 'denied'
  | 'cancelled';
export type GuardDecision = 'pass' | 'continue' | 'stop';
export type GuardGate = 'budget' | 'stuck' | 'iterations';

export type UsageTotals = {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number | null;
  estPromptTokens: number;
  estCompletionTokens: number;
  source: UsageSource;
};

/** run_records：一次运行一行。 */
export type RunRecord = {
  id: string;
  conversationId: string;
  rootJobId: string | null;
  jobId: string | null;
  parentRunId: string | null;
  traceId: string | null;
  userId: string;
  source: ConversationSource;
  preset: string;
  workdirType: WorkdirType;
  modelId: string;
  serviceVersion: string;
  params: Record<string, any>;
  budget: Record<string, any>;
  status: RunStatus;
  endErrorCode: string | null;
  cancelSource: 'user' | 'watchdog' | 'parent' | null;
  guardGate: GuardGate | null;
  submittedAt: Date | null;
  startedAt: Date;
  firstChunkAt: Date | null;
  endedAt: Date | null;
  queueWaitMs: number | null;
  loadMs: number | null;
  durationMs: number | null;
  steps: number;
  toolCalls: number;
  parseFailures: number;
  emptyResponses: number;
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number | null;
  estPromptTokens: number;
  estCompletionTokens: number;
  usageSource: UsageSource;
  incomplete: boolean;
  createdAt: Date;
  updatedAt: Date;
};

export type SlowQuery = { ms: number; sql: string };

/** run_steps：一步一行，九段之和等于 totalMs。 */
export type RunStep = {
  id: string;
  runId: string;
  seq: number;
  startedAt: Date;
  totalMs: number;
  projectMs: number;
  chatTtftMs: number;
  chatStreamMs: number;
  parseMs: number;
  guardMs: number;
  toolsMs: number;
  persistMs: number;
  pushMs: number;
  otherMs: number;
  viewTokens: number;
  viewWindowTokens: number;
  stepsSinceCompaction: number;
  emptyResponse: boolean;
  parseFailed: boolean;
  parseError: string | null;
  rawText: string | null;
  guardDecision: GuardDecision;
  guardGate: GuardGate | null;
  slowQueries: SlowQuery[];
};

/** run_model_calls：一次对服务商的调用一行；runId 为空的是运行之外的调用。 */
export type RunModelCall = {
  id: string;
  runId: string | null;
  stepSeq: number | null;
  conversationId: string | null;
  traceId: string | null;
  toolCallId: string | null;
  kind: ModelCallKind;
  providerId: string;
  modelId: string;
  responseId: string | null;
  finishReason: string | null;
  attempts: number;
  promptTokens: number | null;
  completionTokens: number | null;
  cachedTokens: number | null;
  estPromptTokens: number | null;
  estCompletionTokens: number | null;
  usageSource: UsageSource;
  ttftMs: number | null;
  durationMs: number;
  status: 'ok' | 'error';
  errorCode: string | null;
  units: Record<string, number> | null;
  createdAt: Date;
};

/** run_tool_calls：一次工具调用一行；id 就是 ToolCall 的 id。 */
export type RunToolCall = {
  id: string;
  runId: string;
  stepSeq: number;
  name: string;
  args: Record<string, any>;
  status: 'completed' | 'failed';
  failureCategory: ToolFailureCategory | null;
  errorCode: string | null;
  error: string | null;
  digest: any;
  durationMs: number;
  offloaded: boolean;
  answeredBy: string | null;
  startedAt: Date;
  /** 落行时间——聚合按它取窗口。 */
  createdAt: Date;
};

/** run_compactions：一次压缩一行；modelCallId 连到压缩那次 chatContent。 */
export type RunCompaction = {
  id: string;
  runId: string;
  stepSeq: number;
  scope: string;
  cutSeq: number;
  beforeTokens: number;
  afterTokens: number;
  archivePath: string | null;
  modelCallId: string | null;
  durationMs: number;
  createdAt: Date;
};

/** request_traces：与作业相关的请求一行（有 turnId 或 jobId 才落）。 */
export type RequestTraceRow = Omit<
  HttpRequestTrace,
  'traceId' | 'durationMs'
> & {
  traceId: string;
  durationMs: number | null;
  rootJobId: string | null;
};
