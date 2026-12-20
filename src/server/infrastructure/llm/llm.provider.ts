import * as fs from 'fs/promises';
import * as nodePath from 'path';
import OpenAI, { type APIError } from 'openai';
import type {
  ChatCompletionCreateParams,
  ChatCompletionMessageParam,
} from 'openai/resources/chat/completions';
import logger from '@/server/utils/logger';
import { recordErr } from '@/server/utils/record-err';
import { signals } from '@/server/shared/signal';
import { estimateTokens } from '@/server/utils/estimateTokens';
import { classifyError } from '@/server/modules/agent/domain/errors/error-code';
import type { LlmCallRecord } from '@/shared/types/observability';
import { ModelRegistryService } from '@/server/infrastructure/model-registry/model-registry.service';
import { stripThinking } from '@/server/modules/agent/domain/model/llm-text';
import { resolveSafePath } from '@/server/utils/pathSafety';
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
} from '@/shared/types/llm';
import { Inject } from '@nestjs/common';
import {
  Role,
  type LlmMessage,
  type MessageAttachment,
} from '@/shared/types/entities';
import {
  withRetry,
  withStreamRetry,
  type LlmRetryInfo,
} from '@/server/infrastructure/llm/llm-retry';

/** Embedding API 单次批量上限——超过则自动分批串行拼接，对调用方透明。 */
const EMBED_BATCH_SIZE = Number(process.env.EMBED_BATCH_SIZE) || 32;

// 到响应头的超时（ms），覆盖 SDK 默认 10min；可经 LLM_REQUEST_TIMEOUT_MS 微调。流式响应头到了之后不再有任何期限——
// 首片后挂死与长任务无法区分，作业会一直心跳直到用户取消（基线 jobs §2）。
const LLM_REQUEST_TIMEOUT_MS =
  Number(process.env.LLM_REQUEST_TIMEOUT_MS) || 120_000;

// SDK 内部重试关闭：自动重试只此一家（llm-retry），两层策略相乘会让一次挂死的等待翻几倍。
const LLM_MAX_RETRIES = 0;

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

/** 透明重试要留痕：一条 warn（次数与原因同时进模型调用记录，见可观测性模块）。 */
function reportRetry(
  model: string,
  provider: string,
  retry: LlmRetryInfo,
): void {
  logger.warn(
    `LLM upstream retry ${retry.attempt}/${retry.max} (${retry.code})`,
    {
      model,
      provider,
      status: retry.status ?? 'unknown',
      delayMs: retry.delayMs,
      error: retry.message,
    },
  );
}

/** 服务商回报的用量（OpenAI 兼容字段；各家细节不同，缺的字段保持空）。 */
interface ProviderUsage {
  promptTokens: number;
  completionTokens: number;
  cachedTokens: number | null;
}

function readUsage(usage: unknown): ProviderUsage | null {
  const u = usage as
    | {
        prompt_tokens?: number;
        completion_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
      }
    | undefined;
  if (typeof u?.prompt_tokens !== 'number') return null;
  return {
    promptTokens: u.prompt_tokens,
    completionTokens: u.completion_tokens ?? 0,
    cachedTokens: u.prompt_tokens_details?.cached_tokens ?? null,
  };
}

/** 服务商不认 stream_options（400 且提到它）——按模型记下来，这一调用立刻去掉该参数重发。 */
function rejectsStreamOptions(err: unknown): boolean {
  return (
    (err as APIError)?.status === 400 &&
    /stream_options/i.test((err as Error)?.message ?? '')
  );
}

const noStreamUsage = new Set<string>();

/** 一次对服务商的调用结束：发出事实，归属（运行 / 步 / 工具调用）由记录器按 TraceContext 补。 */
function emitLlmCall(
  record: Omit<
    LlmCallRecord,
    'promptTokens' | 'completionTokens' | 'cachedTokens'
  > & { usage: ProviderUsage | null },
): void {
  const { usage, ...rest } = record;
  signals.emit('llm.call', {
    ...rest,
    promptTokens: usage?.promptTokens ?? null,
    completionTokens: usage?.completionTokens ?? null,
    cachedTokens: usage?.cachedTokens ?? null,
  });
}

export class LlmProvider implements LlmPort {
  private clientCache = new Map<string, OpenAI>();
  /** 语音文件的存放目录（与 FileService 同一个 upload/），写入靠 tts，读取靠 stt。 */
  private readonly uploadDir = nodePath.join(process.cwd(), 'upload');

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

    // 服务商回报的用量在最后一块（stream_options.include_usage）；注册表可按模型关掉，首次被拒也自动回退。
    const wantsStreamUsage =
      modelDef?.streamUsage !== false && !noStreamUsage.has(resolved);
    let finishReason: string | null = null;
    let responseId: string | undefined;
    let usage: ProviderUsage | null = null;

    const openStream = async (withUsage: boolean) =>
      client.chat.completions.create(
        {
          model: modelCode,
          ...defaultParams,
          ...data,
          messages,
          stream: true as const,
          ...(withUsage && { stream_options: { include_usage: true } }),
        },
        { signal },
      );

    // 单次尝试的完整流式调用（create + 消费）；首 delta 前失败可重试
    const makeAttempt = async function* (): AsyncGenerator<
      LlmStreamChunk,
      LlmChatResult
    > {
      let response;
      try {
        response = await openStream(wantsStreamUsage);
      } catch (err) {
        if (!wantsStreamUsage || !rejectsStreamOptions(err)) throw err;
        noStreamUsage.add(resolved);
        logger.warn(
          `stream_options rejected by ${resolved}; retrying without usage — set streamUsage: false in providers.json`,
        );
        response = await openStream(false);
      }

      let content = '';

      for await (const chunk of response) {
        responseId ??= chunk?.id || undefined;
        usage = readUsage(chunk?.usage) ?? usage;
        const choice = chunk?.choices?.[0];
        finishReason = choice?.finish_reason ?? finishReason;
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
          if (finishReason === 'content_filter') {
            throw new Error('Content filter triggered - response incomplete.');
          }
          if (finishReason === 'length') {
            logger.warn('LLM stream truncated: max_tokens limit reached');
          }
          // 用量在 finish_reason 之后的那一块才来（stream_options.include_usage）：要用量就再读一块；不要就到此为止。
          if (usage || !wantsStreamUsage) break;
        }
      }

      return { content, ...(responseId && { responseId }) };
    };

    // 一次调用的完整事实（含透明重试）在结束时发出：用量、耗时、首片——记录器按上下文归属到运行。
    const startedAt = Date.now();
    let ttftMs: number | null = null;
    let attempts = 1;
    let content = '';
    const estPromptTokens = estimateTokens(rawMessages as LlmMessage[]);
    try {
      const inner = withStreamRetry(makeAttempt, signal, retry =>
        reportRetry(resolved, providerId, retry),
      );
      const result = yield* (async function* () {
        let next = await inner.next();
        while (!next.done) {
          const chunk = next.value;
          if (typeof chunk === 'string') {
            content += chunk;
            ttftMs ??= Date.now() - startedAt;
          } else if ('upstreamRetry' in chunk) {
            attempts += 1;
          } else {
            ttftMs ??= Date.now() - startedAt;
          }
          yield chunk;
          next = await inner.next();
        }
        return next.value;
      })();
      emitLlmCall({
        kind: 'chat',
        providerId,
        modelId: resolved,
        responseId: result.responseId ?? null,
        finishReason,
        attempts,
        usage,
        estPromptTokens,
        estCompletionTokens: estimateTokens([
          { role: Role.ASSIST, content: result.content },
        ]),
        ttftMs,
        durationMs: Date.now() - startedAt,
        status: 'ok',
        errorCode: null,
        units: null,
      });
      return result;
    } catch (err) {
      emitLlmCall({
        kind: 'chat',
        providerId,
        modelId: resolved,
        responseId: responseId ?? null,
        finishReason,
        attempts,
        usage,
        estPromptTokens,
        estCompletionTokens: content
          ? estimateTokens([{ role: Role.ASSIST, content }])
          : null,
        ttftMs,
        durationMs: Date.now() - startedAt,
        status: 'error',
        errorCode: classifyError(err),
        units: null,
      });
      // 模型调用是链路上的失败节点：错误体与堆栈只在这里拿得到（事件只带 message / code）。
      recordErr('model', err, {
        model: resolved,
        provider: providerId,
        kind: 'chat',
        attempts,
        durationMs: Date.now() - startedAt,
        code: classifyError(err),
      });
      throw err;
    }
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
    const estPromptTokens = estimateTokens(rawMessages as LlmMessage[]);
    let attempts = 1;
    let finishReason: string | null = null;
    let usage: ProviderUsage | null = null;
    let responseId: string | null = null;
    let content = '';
    const base = {
      providerId,
      modelId: resolved,
      estPromptTokens,
      ttftMs: null as number | null,
      durationMs: 0,
      units: null,
    };
    try {
      const text = await withRetry(
        async () => {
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

            content = response.choices[0]?.message?.content ?? '';
            finishReason = response.choices[0]?.finish_reason ?? null;
            responseId = response.id ?? null;
            usage = readUsage(response.usage);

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
            // 服务商的错误体随归一化进 error.status / details，这里不再单独摊平。
            recordErr('model', err, {
              model: resolved,
              provider: providerId,
              kind: 'compaction',
              attempts,
              durationMs: Date.now() - startedAt,
              code: classifyError(err),
            });
            throw err;
          }
        },
        signal,
        retry => {
          attempts += 1;
          reportRetry(resolved, providerId, retry);
        },
      );
      // 压缩与工具内的元数据提取都走这里：记录器按上下文把它归到压缩或工具调用。
      emitLlmCall({
        ...base,
        kind: 'compaction',
        responseId,
        finishReason,
        attempts,
        usage,
        estCompletionTokens: estimateTokens([{ role: Role.ASSIST, content }]),
        durationMs: Date.now() - startedAt,
        status: 'ok',
        errorCode: null,
      });
      return text;
    } catch (err) {
      emitLlmCall({
        ...base,
        kind: 'compaction',
        responseId,
        finishReason,
        attempts,
        usage,
        estCompletionTokens: content
          ? estimateTokens([{ role: Role.ASSIST, content }])
          : null,
        durationMs: Date.now() - startedAt,
        status: 'error',
        errorCode: classifyError(err),
      });
      throw err;
    }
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
    const startedAt = Date.now();
    const estPromptTokens = estimateTokens(
      texts.map(text => ({ role: Role.USER, content: text })),
    );
    const out: { embedding: number[] }[] = [];
    let batches = 0;
    try {
      for (let i = 0; i < texts.length; i += EMBED_BATCH_SIZE) {
        batches += 1;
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
      // 向量化服务不报用量：只有本地估算，记录里标「估算」。
      emitLlmCall({
        kind: 'embedding',
        providerId,
        modelId: resolved,
        responseId: null,
        finishReason: null,
        attempts: 1,
        usage: null,
        estPromptTokens,
        estCompletionTokens: 0,
        ttftMs: null,
        durationMs: Date.now() - startedAt,
        status: 'ok',
        errorCode: null,
        units: { texts: texts.length, batches },
      });
      return out;
    } catch (err) {
      emitLlmCall({
        kind: 'embedding',
        providerId,
        modelId: resolved,
        responseId: null,
        finishReason: null,
        attempts: 1,
        usage: null,
        estPromptTokens,
        estCompletionTokens: 0,
        ttftMs: null,
        durationMs: Date.now() - startedAt,
        status: 'error',
        errorCode: classifyError(err),
        units: { texts: texts.length, batches },
      });
      throw err;
    }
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

    const ttsDir = nodePath.join(this.uploadDir, 'tts');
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

    // filePath 来自调用方（HTTP 入参或模型给出的工具入参），必须钉在 upload/ 内。
    const fileBuffer = await fs.readFile(
      resolveSafePath(params.filePath, this.uploadDir),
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
