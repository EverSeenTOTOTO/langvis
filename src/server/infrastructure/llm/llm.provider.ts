import * as fs from 'fs/promises';
import * as nodePath from 'path';
import OpenAI, { type APIError } from 'openai';
import type {
  ChatCompletionCreateParams,
  ChatCompletionMessageParam,
} from 'openai/resources/chat/completions';
import logger from '@/server/utils/logger';
import { traceGen, traceSync } from '@/server/utils/otel';
import { ModelRegistryService } from '@/server/infrastructure/model-registry.service';
import { stripThinking } from '@/server/modules/agent/domain/model/llm-text';
import type { ModelDefinition, ModelType } from '@/shared/types/provider';
import type {
  LlmPort,
  LlmStreamChunk,
  LlmChatResult,
} from '@/server/shared/llm.port';
import type {
  TextToSpeechInput,
  TextToSpeechOutput,
  SpeechToTextInput,
  SpeechToTextOutput,
} from '@/server/shared/llm.types';
import { Inject } from '@nestjs/common';
import {
  Role,
  type LlmMessage,
  type MessageAttachment,
} from '@/shared/types/entities';
import {
  LLM_STREAM_MAX_RETRIES,
  withRetry,
  withStreamRetry,
} from '@/server/infrastructure/llm/llm-retry';

/** Embedding API 单次批量上限——超过则自动分批串行拼接，对调用方透明。 */
const EMBED_BATCH_SIZE = Number(process.env.EMBED_BATCH_SIZE) || 32;

// 单请求超时（ms），覆盖 SDK 默认 10min——供应商挂死按此超时，避免 SSE 端无限等待；可经 LLM_REQUEST_TIMEOUT_MS 微调。
const LLM_REQUEST_TIMEOUT_MS =
  Number(process.env.LLM_REQUEST_TIMEOUT_MS) || 120_000;

/** 重试上限——timeout 会触发 SDK 重试，压低到 1 以免单次挂死的墙钟等待被翻倍。 */
const LLM_MAX_RETRIES = 1;

// WEB_FETCH_PROXY 与 WebFetch 工具共用：设了则 LLM 出站请求走代理。proxy 是 Bun 非标准选项，故 cast 回 RequestInit。
function withProxy(init: RequestInit = {}): RequestInit {
  const proxy = process.env.WEB_FETCH_PROXY;
  if (proxy) {
    return { ...init, proxy } as RequestInit;
  }
  return init;
}

function toMultimodalContent(
  content: string,
  attachments?: MessageAttachment[] | null,
):
  | string
  | Array<{
      type: 'text' | 'image_url';
      text?: string;
      image_url?: { url: string };
    }> {
  if (!attachments || attachments.length === 0) {
    return content;
  }

  const parts: Array<{
    type: 'text' | 'image_url';
    text?: string;
    image_url?: { url: string };
  }> = [];

  if (content.trim()) {
    parts.push({ type: 'text', text: content });
  }

  for (const att of attachments) {
    if (att.mimeType.startsWith('image/')) {
      parts.push({
        type: 'image_url',
        image_url: { url: att.url },
      });
    }
  }

  return parts.length > 0 ? parts : content;
}

function toOpenAIMessages(
  messages: LlmMessage[],
): ChatCompletionMessageParam[] {
  return messages.map(msg => {
    if (msg.role === 'user' && msg.attachments?.length) {
      return {
        role: 'user' as const,
        content: toMultimodalContent(msg.content, msg.attachments),
      } as ChatCompletionMessageParam;
    }

    return {
      role: msg.role,
      content: msg.content,
    } as ChatCompletionMessageParam;
  });
}

/** content 可能是 string / 多模态数组 / null；日志取可读文本（非文本 part 标类型占位）。 */
function messageText(content: ChatCompletionMessageParam['content']): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(part =>
        part.type === 'text' ? (part.text ?? '') : `[${part.type}]`,
      )
      .join('');
  }
  return '';
}

/** 调试日志：request 头一行（含 messageCount），随后每条消息以 `Role: Msg` 直出，避免整坨 JSON。 */
function logLLMRequest(
  resolved: string,
  data: Partial<ChatCompletionCreateParams>,
  defaultTemp: number | undefined,
  messages: ChatCompletionMessageParam[],
): void {
  const visible = messages.filter(msg => msg.role !== Role.SYSTEM);
  logger.debug('LLM call request', {
    model: resolved,
    temperature: data.temperature ?? defaultTemp,
    stop: data.stop,
    messageCount: visible.length,
  });
  for (const msg of visible) {
    logger.debug(`${msg.role}: ${messageText(msg.content)}`);
  }
}

export class LlmProvider implements LlmPort {
  private clientCache = new Map<string, OpenAI>();

  constructor(
    @Inject(ModelRegistryService)
    private readonly modelRegistry: ModelRegistryService,
  ) {}

  private getOrCreateClient(providerId: string): OpenAI {
    const cached = this.clientCache.get(providerId);
    if (cached) return cached;

    const provider = this.modelRegistry.getProvider(providerId);
    if (!provider) {
      throw new Error(`Provider not found: ${providerId}`);
    }

    const client = new OpenAI({
      baseURL: provider.baseUrl,
      apiKey: provider.apiKey,
      timeout: LLM_REQUEST_TIMEOUT_MS,
      maxRetries: LLM_MAX_RETRIES,
      ...(process.env.WEB_FETCH_PROXY && {
        fetch: (url, init) => fetch(url, withProxy(init)),
      }),
    });

    this.clientCache.set(providerId, client);
    return client;
  }

  private resolveProviderId(modelId: string): string {
    const idx = modelId.indexOf(':');
    return idx > 0 ? modelId.slice(0, idx) : modelId;
  }

  private resolveModelCode(modelId: string): string {
    const idx = modelId.indexOf(':');
    return idx > 0 ? modelId.slice(idx + 1) : modelId;
  }

  private resolveModel(modelId: string | undefined, type: ModelType): string {
    if (modelId) return modelId;
    const model = this.modelRegistry.getDefaultModel(type);
    if (!model) throw new Error(`No ${type} model available`);
    return model.id;
  }

  /** 某 type 的默认模型（委托 registry）*/
  getDefaultModel(type: ModelType): ModelDefinition | undefined {
    return this.modelRegistry.getDefaultModel(type);
  }

  async *chat(
    modelId: string | undefined,
    data: Partial<ChatCompletionCreateParams>,
    signal: AbortSignal,
  ): AsyncGenerator<LlmStreamChunk, LlmChatResult, void> {
    const resolved = this.resolveModel(modelId, 'chat');
    const providerId = this.resolveProviderId(resolved);
    const modelCode = this.resolveModelCode(resolved);
    const client = this.getOrCreateClient(providerId);

    const modelDef = this.modelRegistry.getModel(resolved);
    const defaults = modelDef?.defaults;
    const defaultParams = {
      temperature: defaults?.temperature,
      top_p: defaults?.topP,
      ...(defaults?.extraBody ?? {}),
    };

    const rawMessages = data.messages ?? [];
    const messages = toOpenAIMessages(rawMessages as LlmMessage[]);

    logLLMRequest(resolved, data, defaultParams.temperature, messages);

    // 单次尝试的完整流式调用（create + 消费）；首 delta 前失败可重试
    const makeAttempt = () =>
      traceGen<LlmStreamChunk, LlmChatResult>(
        'gen_ai.chat',
        {
          'gen_ai.request.model': resolved,
          'gen_ai.provider': providerId,
          'gen_ai.request.message_count': messages.length,
        },
        span =>
          (async function* () {
            const response = await client.chat.completions.create(
              {
                model: modelCode,
                ...defaultParams,
                ...data,
                messages,
                stream: true as const,
              },
              { signal },
            );

            let content = '';
            let responseId: string | undefined;

            for await (const chunk of response) {
              responseId ??= chunk?.id || undefined;
              const choice = chunk?.choices?.[0];
              const finishReason = choice?.finish_reason;
              const delta = choice?.delta as
                | {
                    content?: string;
                    reasoning_content?: string;
                    reasoning?: string;
                  }
                | undefined;

              // 原生思维链（reasoning_content / reasoning）单独成道，不进 content（信封解析不受污染）
              const reasoning = delta?.reasoning_content ?? delta?.reasoning;
              if (reasoning) yield { reasoning };

              if (delta?.content) {
                content += delta.content;
                yield delta.content;
              }

              if (finishReason) {
                span.setAttribute(
                  'gen_ai.response.finish_reason',
                  finishReason,
                );
                if (finishReason === 'content_filter') {
                  throw new Error(
                    'Content filter triggered - response incomplete.',
                  );
                }
                if (finishReason === 'length') {
                  logger.warn('LLM stream truncated: max_tokens limit reached');
                }
                break;
              }
            }

            return { content, ...(responseId && { responseId }) };
          })(),
      );

    return yield* withStreamRetry(
      makeAttempt,
      signal,
      (attempt, err, delay) => {
        const apiError = err as APIError;
        logger.warn(`LLM stream retry ${attempt}/${LLM_STREAM_MAX_RETRIES}`, {
          model: resolved,
          provider: providerId,
          status: apiError?.status ?? 'unknown',
          delayMs: delay,
          error: apiError?.error ?? apiError?.message ?? String(err),
        });
      },
    );
  }

  async chatContent(
    modelId: string | undefined,
    data: Partial<ChatCompletionCreateParams>,
    signal: AbortSignal,
  ): Promise<string> {
    const resolved = this.resolveModel(modelId, 'chat');
    const providerId = this.resolveProviderId(resolved);
    const modelCode = this.resolveModelCode(resolved);
    const client = this.getOrCreateClient(providerId);

    const modelDef = this.modelRegistry.getModel(resolved);
    const defaults = modelDef?.defaults;
    const defaultParams = {
      temperature: defaults?.temperature,
      top_p: defaults?.topP,
      ...(defaults?.extraBody ?? {}),
    };

    const rawMessages = data.messages ?? [];
    const messages = toOpenAIMessages(rawMessages as LlmMessage[]);

    logLLMRequest(resolved, data, defaultParams.temperature, messages);

    const startedAt = Date.now();
    return withRetry(
      () =>
        traceSync(
          'gen_ai.chat',
          {
            'gen_ai.request.model': resolved,
            'gen_ai.provider': providerId,
            'gen_ai.request.message_count': messages.length,
          },
          async span => {
            try {
              const response = await client.chat.completions.create(
                {
                  model: modelCode,
                  ...defaultParams,
                  ...data,
                  messages,
                  stream: false,
                },
                { signal },
              );

              const content = response.choices[0]?.message?.content ?? '';
              const finishReason = response.choices[0]?.finish_reason;

              span.setAttribute(
                'gen_ai.response.finish_reason',
                finishReason ?? 'none',
              );
              span.setAttribute(
                'gen_ai.response.content_length',
                content.length,
              );

              if (finishReason === 'content_filter') {
                throw new Error(
                  'Content filter triggered - response incomplete.',
                );
              }
              if (finishReason === 'length') {
                logger.warn('LLM response truncated: max_tokens limit reached');
              }

              logger.info('LLM call done', {
                model: resolved,
                durationMs: Date.now() - startedAt,
              });
              return stripThinking(content);
            } catch (err) {
              const apiError = err as APIError;
              logger.error('LLM call failed', {
                model: resolved,
                provider: providerId,
                status: apiError?.status ?? 'unknown',
                durationMs: Date.now() - startedAt,
                error: apiError?.error ?? apiError?.message ?? String(err),
              });
              throw err;
            }
          },
        ),
      signal,
      (attempt, err, delay) => {
        const apiError = err as APIError;
        logger.warn(`LLM retry ${attempt}/${LLM_STREAM_MAX_RETRIES}`, {
          model: resolved,
          provider: providerId,
          status: apiError?.status ?? 'unknown',
          delayMs: delay,
          error: apiError?.error ?? apiError?.message ?? String(err),
        });
      },
    );
  }

  async embed(
    modelId: string | undefined,
    texts: string[],
    signal: AbortSignal,
  ): Promise<{ embedding: number[] }[]> {
    const resolved = this.resolveModel(modelId, 'embedding');
    const providerId = this.resolveProviderId(resolved);
    const modelCode = this.resolveModelCode(resolved);
    const provider = this.modelRegistry.getProvider(providerId);
    if (!provider) throw new Error(`Provider not found: ${providerId}`);

    const model = this.modelRegistry.getModel(resolved);
    const endpoint = model?.endpoint ?? '/embeddings';
    const url = `${provider.baseUrl}${endpoint}`;
    const headers = {
      Authorization: `Bearer ${provider.apiKey}`,
      'Content-Type': 'application/json',
    };

    // provider 单批有上限——自动分批串行，按输入顺序拼回，对调用方透明。
    const out: { embedding: number[] }[] = [];
    for (let i = 0; i < texts.length; i += EMBED_BATCH_SIZE) {
      const batch = texts.slice(i, i + EMBED_BATCH_SIZE);
      const response = await fetch(
        url,
        withProxy({
          method: 'POST',
          headers,
          body: JSON.stringify({ model: modelCode, texts: batch }),
          signal,
        }),
      );

      if (!response.ok) {
        const text = await response.text();
        throw new Error(`Embedding API failed: ${response.status} - ${text}`);
      }

      const result = (await response.json()) as { embeddings: number[][] };
      for (const emb of result.embeddings) out.push({ embedding: emb });
    }
    return out;
  }

  async tts(
    modelId: string | undefined,
    params: TextToSpeechInput,
    signal: AbortSignal,
  ): Promise<TextToSpeechOutput> {
    const resolved = this.resolveModel(modelId, 'tts');
    const providerId = this.resolveProviderId(resolved);
    const provider = this.modelRegistry.getProvider(providerId);
    if (!provider) throw new Error(`Provider not found: ${providerId}`);

    const model = this.modelRegistry.getModel(resolved);
    const endpoint = model?.endpoint ?? '/tts';
    const url = `${provider.baseUrl.replace(/\/v1$/, '')}${endpoint}`;

    const payload = {
      audio: {
        voice_type: params.voice,
        emotion: params.emotion || 'hate',
        encoding: 'mp3',
        speed_ratio: params.speedRatio || 1.2,
      },
      request: {
        reqid: params.reqId,
        text: params.text,
        operation: 'query',
      },
    };

    const response = await fetch(
      url,
      withProxy({
        method: 'POST',
        headers: {
          Authorization: `Bearer ${provider.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
        signal,
      }),
    );

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`TTS API failed: ${response.status} - ${text}`);
    }

    const data = await response.json();

    if (data.error) {
      throw new Error(
        `TTS API error: ${data.error.message_cn || data.error.message}`,
      );
    }
    if (data.code !== 3000) {
      throw new Error(`TTS API failed: ${data.message}`);
    }
    if (!data.data) {
      throw new Error('No audio data received from TTS API');
    }

    const ttsDir = nodePath.join(process.cwd(), 'upload', 'tts');
    await fs.mkdir(ttsDir, { recursive: true });

    const audioBuffer = Buffer.from(data.data, 'base64');
    const filename = `${params.reqId}.mp3`;
    const filePath = nodePath.join(ttsDir, filename);
    await fs.writeFile(filePath, audioBuffer);

    return { voice: params.voice, filePath: `tts/${filename}` };
  }

  async stt(
    modelId: string | undefined,
    params: SpeechToTextInput,
    signal: AbortSignal,
  ): Promise<SpeechToTextOutput> {
    const resolved = this.resolveModel(modelId, 'stt');
    const providerId = this.resolveProviderId(resolved);
    const modelCode = this.resolveModelCode(resolved);
    const provider = this.modelRegistry.getProvider(providerId);
    if (!provider) throw new Error(`Provider not found: ${providerId}`);

    const model = this.modelRegistry.getModel(resolved);
    const endpoint = model?.endpoint ?? '/audio/transcriptions';
    const url = `${provider.baseUrl}${endpoint}`;

    const fileBuffer = await fs.readFile(
      nodePath.join(process.cwd(), 'upload', params.filePath),
    );
    const filename = nodePath.basename(params.filePath);
    const file = new File([new Uint8Array(fileBuffer)], filename, {
      type: params.mimeType,
    });

    const formData = new FormData();
    formData.append('file', file);
    formData.append('model', modelCode);
    formData.append('language', params.language || '');
    formData.append('temperature', String(params.temperature ?? 0));
    formData.append('response_format', 'verbose_json');
    formData.append('timestamp_granularities[]', 'word');
    formData.append('diarize', String(params.diarize ?? true));

    const response = await fetch(
      url,
      withProxy({
        method: 'POST',
        headers: {
          Authorization: `Bearer ${provider.apiKey}`,
        },
        body: formData,
        signal,
      }),
    );

    if (!response.ok) {
      const text = await response.text();
      throw new Error(`STT API failed: ${response.status} - ${text}`);
    }

    const data = await response.json();

    if (data.error) {
      throw new Error(
        `STT API error: ${data.error.message || JSON.stringify(data.error)}`,
      );
    }

    return {
      task: data.task,
      language: data.language,
      text: data.text,
      requestId: data.request_id,
    };
  }
}
