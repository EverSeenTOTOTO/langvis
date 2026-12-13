import type { ChatCompletionCreateParams } from 'openai/resources/chat/completions';
import type {
  TextToSpeechInput,
  TextToSpeechOutput,
  SpeechToTextInput,
  SpeechToTextOutput,
} from '@/shared/types/llm';

// LlmPort — LLM 单一内核契约（LlmProvider 对外表面）。各方法 per-call 传 modelId，缺省由实现回退该 type 默认模型。
// 透明重试在实现内部（llm-retry），每次重发以 upstreamRetry 分片下行可见；调用方仍只拿最终结果或最后错误。

/** LLM_PORT 的 DI token。契约与 token 住在 shared kernel 而非 infra：agent 的 domain 层引用本契约，domain 不得依赖 infra。 */
export const LLM_PORT = Symbol('LLM_PORT');

/** 原生思维链流式分片（qwen/deepseek 的 reasoning_content / OpenAI 风格 reasoning）。 */
export interface LlmReasoningChunk {
  reasoning: string;
}

/** 传输层透明重试信号：上游这次请求尚无任何产出就失败，正在退避重发——不是终态，不中断生成。 */
export interface LlmUpstreamRetry {
  /** 第几次重发（从 1 起）。 */
  attempt: number;
  max: number;
  /** 失败归类：connection / rate_limited / server。 */
  code: string;
  /** 重发前的等待时长。 */
  delayMs: number;
}

export type LlmStreamChunk =
  | string
  | LlmReasoningChunk
  | { upstreamRetry: LlmUpstreamRetry };

export interface LlmPort {
  chat(
    modelId: string | undefined,
    data: Partial<ChatCompletionCreateParams>,
    signal: AbortSignal,
  ): AsyncGenerator<LlmStreamChunk, LlmChatResult, void>;

  chatContent(
    modelId: string | undefined,
    data: Partial<ChatCompletionCreateParams>,
    signal: AbortSignal,
  ): Promise<string>;

  embed(
    modelId: string | undefined,
    texts: string[],
    signal: AbortSignal,
  ): Promise<{ embedding: number[] }[]>;

  tts(
    modelId: string | undefined,
    params: TextToSpeechInput,
    signal: AbortSignal,
  ): Promise<TextToSpeechOutput>;

  stt(
    modelId: string | undefined,
    params: SpeechToTextInput,
    signal: AbortSignal,
  ): Promise<SpeechToTextOutput>;
}

/** chat() 的完成值:完整内容 + 上游响应 id(attempt 至多派发一次的对账凭据,个别供应商不回)。 */
export interface LlmChatResult {
  content: string;
  responseId?: string;
}
