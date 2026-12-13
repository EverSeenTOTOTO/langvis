import type { ChatCompletionCreateParams } from 'openai/resources/chat/completions';
import type {
  TextToSpeechInput,
  TextToSpeechOutput,
  SpeechToTextInput,
  SpeechToTextOutput,
} from './llm.types';

// LlmPort — LLM 单一内核契约（LlmProvider 对外表面）。各方法 per-call 传 modelId，缺省由实现回退该 type 默认模型。
// 传输重试在实现内部屏蔽（llm-retry），调用方只看到最终结果或最后错误。

/** 原生思维链流式分片（qwen/deepseek 的 reasoning_content / OpenAI 风格 reasoning）。 */
export interface LlmReasoningChunk {
  reasoning: string;
}

export type LlmStreamChunk = string | LlmReasoningChunk;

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
