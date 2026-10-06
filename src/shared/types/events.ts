// RunEvent 领域事实、EnrichedEvent 富化元数据、StreamFrame 传输帧；客户端按 run_view 整包渲染。

import { RunStatus } from './agent';
import { AwaitingInputProjection, ReActStep } from './render';

// ─── 领域事件 ───

// 错误分类码——error/tool_error 事件的可选分类，客户端据此映射文案与重试提示。 稳定契约：新增只追加不重命名。
export type RunErrorCode =
  | 'rate_limited'
  | 'auth'
  | 'provider'
  | 'timeout'
  | 'context_overflow'
  | 'parse'
  | 'internal';

// Agent 运行过程中的全部事实。 纯业务语义，不含传输/执行元数据。
export type RunEvent =
  | { type: 'start' }
  | { type: 'text_chunk'; content: string }
  | { type: 'thought'; content: string }
  | {
      type: 'tool_call';
      callId: string;
      toolName: string;
      toolArgs: Record<string, unknown>;
    }
  | { type: 'tool_progress'; callId: string; data: unknown }
  | {
      type: 'tool_result';
      callId: string;
      toolName: string;
      output: unknown;
    }
  | {
      type: 'tool_error';
      callId: string;
      toolName: string;
      error: string;
      code?: RunErrorCode;
    }
  | { type: 'final' }
  | { type: 'cancelled'; reason: string }
  | { type: 'error'; error: string; code?: RunErrorCode }
  | { type: 'audio'; filePath: string; voice?: string }
  | { type: 'loop_usage'; used: number; total: number }
  // 轮次定稿工件：loop 各 push 点的全文（≡ LLM 所见），仅供会话侧消息投影持久化——不入 eventStream
  // （与 text_chunk 重复）、不进客户端缓冲（ActiveRun 短路）。snapshot = run 内折叠快照（run_snapshot 行）。
  | { type: 'round'; content: string }
  | { type: 'observation'; content: string }
  | { type: 'snapshot'; content: string }
  | { type: 'hook'; hookId: string; summary: string; data?: unknown };

// ─── 应用层富化 ───

// RunEvent + 执行元数据。 AgentRun 在推送时注入 runId / at。
export type EnrichedEvent = RunEvent & {
  runId: string;
  at: number;
};

/** 一次 hook 生效的投影记录（RunView.hooks / run_view.hooks 的元素）。 */
export interface HookRecord {
  hookId: string;
  summary: string;
  data?: unknown;
}

// ─── 传输帧 ───

// SSE 传输帧：投影帧 run_view = 服务端 fold 的整包 RunView；增量帧 run_events = 未下发的原始事件（CLI 翻译消费）；控制帧 = 通道状态 + 用量遥测。
export type StreamFrame =
  | { type: 'connected' }
  | { type: 'session_replaced' }
  | { type: 'queued'; content: string; assistantMessageId: string }
  | {
      type: 'run_events';
      messageId: string;
      runId: string;
      events: EnrichedEvent[];
    }
  | {
      type: 'run_view';
      messageId: string;
      runId: string;
      content: string;
      steps: ReActStep[];
      status: RunStatus;
      awaitingInput: AwaitingInputProjection | null;
      audio: { filePath: string; voice?: string } | null;
      hooks: HookRecord[];
    }
  // 上下文用量控制帧：conversation_usage 是会话层基线（全员可见，conv 自算直发）；
  // loop_usage 是 per-run 事实（见 RunEvent），conv 桥接时翻译为此控制帧下发（不带 at/messageId）。
  | { type: 'conversation_usage'; used: number; total: number }
  | { type: 'loop_usage'; runId: string; used: number; total: number };
