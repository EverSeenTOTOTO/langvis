import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import { join } from 'path';
import { LlmProvider } from '@/server/infrastructure/llm/llm.provider';
import { ModelRegistryService } from '@/server/infrastructure/model-registry/model-registry.service';
import type { ProviderDefinition } from '@/shared/types/provider';
import { signals, type SignalMap } from '@/server/shared/signal';

vi.mock('fs/promises', () => ({
  readFile: vi.fn().mockResolvedValue(Buffer.from('audio-bytes')),
  mkdir: vi.fn().mockResolvedValue(undefined),
  writeFile: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('path', async importOriginal => {
  const actual = await importOriginal<typeof import('path')>();
  return {
    ...actual,
    join: actual.join,
    basename: actual.basename,
  };
});

function mockModelRegistry(
  provider: Partial<ProviderDefinition> = {},
  modelEndpoint?: string,
): ModelRegistryService {
  const fullProvider: ProviderDefinition = {
    id: '302',
    name: '302AI',
    baseUrl: 'https://api.302.ai/v1',
    apiKey: 'test-key',
    models: [
      {
        id: '302:whisper-v3-turbo',
        name: 'Whisper V3 Turbo',
        type: 'stt',
        endpoint: modelEndpoint ?? '/audio/transcriptions',
      },
    ],
    ...provider,
  } as ProviderDefinition;

  return {
    getProvider: vi.fn().mockReturnValue(fullProvider),
    getModel: vi.fn().mockReturnValue(fullProvider.models[0]),
    getDefaultModel: vi.fn().mockReturnValue(fullProvider.models[0]),
  } as unknown as ModelRegistryService;
}

const sampleApiResponse = {
  task: 'transcribe',
  language: 'zh',
  text: '你好世界',
  request_id: 'req-123',
};

describe('LlmProvider.stt', () => {
  let llmService: LlmProvider;
  let modelRegistry: ModelRegistryService;

  beforeEach(() => {
    vi.restoreAllMocks();
    modelRegistry = mockModelRegistry();
    llmService = new LlmProvider(modelRegistry);
  });

  it('should send multipart/form-data with correct fields', async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(sampleApiResponse),
    });
    vi.stubGlobal('fetch', fetchSpy);

    await llmService.stt(
      undefined,
      {
        filePath: 'stt/test.mp3',
        mimeType: 'audio/mp3',
        language: 'zh',
        temperature: 0,
        diarize: true,
      },
      new AbortController().signal,
    );

    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://api.302.ai/v1/audio/transcriptions');
    expect(init.method).toBe('POST');
    expect(init.headers).toEqual({
      Authorization: 'Bearer test-key',
    });
    expect(init.body).toBeInstanceOf(FormData);
  });

  it('reads the audio from under upload/ only — traversal is rejected before any I/O', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);

    await expect(
      llmService.stt(
        undefined,
        { filePath: '../../.env', mimeType: 'audio/mp3' },
        new AbortController().signal,
      ),
    ).rejects.toThrow('Invalid filename');

    expect(vi.mocked(fs.readFile)).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('resolves a legitimate filePath against upload/', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve(sampleApiResponse),
      }),
    );

    await llmService.stt(
      undefined,
      { filePath: 'stt/test.mp3', mimeType: 'audio/mp3' },
      new AbortController().signal,
    );

    expect(vi.mocked(fs.readFile)).toHaveBeenCalledWith(
      join(process.cwd(), 'upload', 'stt', 'test.mp3'),
    );
  });

  it('should return transcribed text from API response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve(sampleApiResponse),
      }),
    );

    const result = await llmService.stt(
      undefined,
      {
        filePath: 'stt/test.mp3',
        mimeType: 'audio/mp3',
      },
      new AbortController().signal,
    );

    expect(result).toEqual({
      task: 'transcribe',
      language: 'zh',
      text: '你好世界',
      requestId: 'req-123',
    });
  });

  it('should throw on non-ok HTTP response', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 429,
        text: () => Promise.resolve('rate limited'),
      }),
    );

    await expect(
      llmService.stt(
        undefined,
        {
          filePath: 'stt/test.mp3',
          mimeType: 'audio/mp3',
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow('STT API failed: 429 - rate limited');
  });

  it('should throw when API returns an error object', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        json: () =>
          Promise.resolve({
            error: { message: 'invalid file format' },
          }),
      }),
    );

    await expect(
      llmService.stt(
        undefined,
        {
          filePath: 'stt/test.mp3',
          mimeType: 'audio/mp3',
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow('STT API error: invalid file format');
  });

  it('should throw when provider is not found', async () => {
    const badModelRegistry = {
      getProvider: vi.fn().mockReturnValue(undefined),
      getModel: vi.fn().mockReturnValue(undefined),
      getDefaultModel: vi
        .fn()
        .mockReturnValue({ id: '302:whisper-v3-turbo', type: 'stt' }),
    } as unknown as ModelRegistryService;

    const service = new LlmProvider(badModelRegistry);

    await expect(
      service.stt(
        undefined,
        {
          filePath: 'stt/test.mp3',
          mimeType: 'audio/mp3',
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow('Provider not found');
  });

  it('should use model endpoint override when defined', async () => {
    modelRegistry = mockModelRegistry({}, '/custom/stt');
    llmService = new LlmProvider(modelRegistry);

    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      json: () => Promise.resolve(sampleApiResponse),
    });
    vi.stubGlobal('fetch', fetchSpy);

    await llmService.stt(
      undefined,
      {
        filePath: 'stt/test.mp3',
        mimeType: 'audio/mp3',
      },
      new AbortController().signal,
    );

    const [url] = fetchSpy.mock.calls[0];
    expect(url).toBe('https://api.302.ai/v1/custom/stt');
  });
});

describe('LlmProvider.embed', () => {
  let llmService: LlmProvider;

  beforeEach(() => {
    vi.restoreAllMocks();
    const provider = {
      id: '302',
      name: '302AI',
      baseUrl: 'https://api.302.ai/v1',
      apiKey: 'test-key',
      models: [{ id: '302:emb', type: 'embedding' }],
    };
    const modelRegistry = {
      getProvider: vi.fn().mockReturnValue(provider),
      // undefined → endpoint defaults to '/embeddings'
      getModel: vi.fn().mockReturnValue(undefined),
      getDefaultModel: vi.fn().mockReturnValue(provider.models[0]),
    } as unknown as ModelRegistryService;
    llmService = new LlmProvider(modelRegistry);
  });

  it('batches by EMBED_BATCH_SIZE (32) and concatenates results in input order', async () => {
    const texts = Array.from({ length: 75 }, (_, i) => String(i));
    const fetchSpy = vi.fn(async (_url, init) => {
      const body = JSON.parse((init as { body: string }).body) as {
        texts: string[];
      };
      return {
        ok: true,
        json: () =>
          Promise.resolve({
            embeddings: body.texts.map(t => [Number(t)]),
          }),
      };
    });
    vi.stubGlobal('fetch', fetchSpy);

    const result = await llmService.embed(
      '302:emb',
      texts,
      new AbortController().signal,
    );

    // 75 texts → 32 + 32 + 11
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    const batchSizes = fetchSpy.mock.calls.map(
      ([, init]) =>
        (JSON.parse((init as { body: string }).body).texts as string[]).length,
    );
    expect(batchSizes).toEqual([32, 32, 11]);

    expect(result).toHaveLength(75);
    expect(result.map(r => r.embedding[0])).toEqual(
      Array.from({ length: 75 }, (_, i) => i),
    );
  });

  it('sends a single batch when texts ≤ 32', async () => {
    const fetchSpy = vi.fn(async (_url, init) => {
      const body = JSON.parse((init as { body: string }).body) as {
        texts: string[];
      };
      return {
        ok: true,
        json: () => Promise.resolve({ embeddings: body.texts.map(() => [1]) }),
      };
    });
    vi.stubGlobal('fetch', fetchSpy);

    await llmService.embed(
      '302:emb',
      ['a', 'b', 'c'],
      new AbortController().signal,
    );

    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('throws on a failing batch — no partial success leaks to the caller', async () => {
    let call = 0;
    const fetchSpy = vi.fn(async () => {
      call += 1;
      if (call === 2) {
        return { ok: false, status: 500, text: () => Promise.resolve('boom') };
      }
      return { ok: true, json: () => Promise.resolve({ embeddings: [[1]] }) };
    });
    vi.stubGlobal('fetch', fetchSpy);

    await expect(
      llmService.embed(
        '302:emb',
        Array.from({ length: 40 }, (_, i) => String(i)),
        new AbortController().signal,
      ),
    ).rejects.toThrow('Embedding API failed: 500 - boom');
  });
});

const sseResponse = (chunks: unknown[]) => {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(c)}\n\n`));
      }
      controller.enqueue(encoder.encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
};
const jsonError = (status: number, error: Record<string, unknown>) =>
  new Response(JSON.stringify({ error }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
const chunkOf = (
  delta: Record<string, unknown>,
  finish: string | null = null,
) => ({
  id: 'chatcmpl_x',
  object: 'chat.completion.chunk',
  created: 1,
  model: 'm',
  choices: [{ index: 0, delta, finish_reason: finish }],
});
const USAGE = {
  prompt_tokens: 1234,
  completion_tokens: 56,
  total_tokens: 1290,
  prompt_tokens_details: { cached_tokens: 100 },
};

async function drain(
  stream: AsyncGenerator<
    string | { reasoning: string } | { upstreamRetry: unknown }
  >,
) {
  let content = '';
  for (;;) {
    const next = await stream.next();
    if (next.done)
      return { content, result: next.value as { responseId?: string } };
    if (typeof next.value === 'string') content += next.value;
  }
}

describe('LlmProvider.chat —— 服务商用量的提取', () => {
  let llmService: LlmProvider;
  const calls: SignalMap['llm.call'][] = [];
  let off: () => void;

  beforeEach(() => {
    vi.restoreAllMocks();
    const provider = {
      id: '302',
      name: '302AI',
      baseUrl: 'https://api.302.ai/v1',
      apiKey: 'test-key',
      models: [{ id: '302:chat', type: 'chat', contextSize: 8000 }],
    };
    const registry = {
      getProvider: vi.fn().mockReturnValue(provider),
      getModel: vi.fn().mockReturnValue(provider.models[0]),
      getDefaultModel: vi.fn().mockReturnValue(provider.models[0]),
    } as unknown as ModelRegistryService;
    llmService = new LlmProvider(registry);
    calls.length = 0;
    off = signals.on('llm.call', c => calls.push(c));
  });
  afterEach(() => {
    off();
    vi.unstubAllGlobals();
  });

  it('请求带 stream_options.include_usage;finish_reason 之后那一块的 usage 被读到并随 llm.call 发出', async () => {
    const bodies: Array<{ stream_options?: unknown }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        bodies.push(JSON.parse((init as { body: string }).body));
        return sseResponse([
          chunkOf({ content: 'he' }),
          chunkOf({}, 'stop'),
          { ...chunkOf({}), choices: [], usage: USAGE },
        ]);
      }),
    );
    const { content, result } = await drain(
      await llmService.chat(
        '302:chat',
        { messages: [{ role: 'user', content: 'hi' }] },
        new AbortController().signal,
      ),
    );
    expect(content).toBe('he');
    expect(result.responseId).toBe('chatcmpl_x');
    expect(bodies).toHaveLength(1);
    expect(bodies[0]!.stream_options).toEqual({ include_usage: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      kind: 'chat',
      status: 'ok',
      finishReason: 'stop',
      attempts: 1,
      promptTokens: 1234,
      completionTokens: 56,
      cachedTokens: 100,
    });
  });

  it('服务商不认 stream_options(400):同一调用去掉它重发,之后不再带;用量退回估算', async () => {
    const bodies: Array<{ stream_options?: unknown }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        const body = JSON.parse((init as { body: string }).body) as {
          stream_options?: unknown;
        };
        bodies.push(body);
        if (body.stream_options) {
          return jsonError(400, {
            message: 'Unrecognized request argument supplied: stream_options',
            type: 'invalid_request_error',
          });
        }
        return sseResponse([chunkOf({ content: 'ok' }), chunkOf({}, 'stop')]);
      }),
    );
    const messages = [{ role: 'user' as const, content: 'hi' }];
    const first = await drain(
      await llmService.chat(
        '302:chat',
        { messages },
        new AbortController().signal,
      ),
    );
    expect(first.content).toBe('ok');
    expect(bodies.map(b => b.stream_options !== undefined)).toEqual([
      true,
      false,
    ]);
    expect(calls[0]).toMatchObject({
      kind: 'chat',
      status: 'ok',
      promptTokens: null,
      cachedTokens: null,
    });
    expect(calls[0]!.estPromptTokens).toBeGreaterThan(0);
    // 回退按模型记住:下一次调用直接不带
    await drain(
      await llmService.chat(
        '302:chat',
        { messages },
        new AbortController().signal,
      ),
    );
    expect(bodies.map(b => b.stream_options !== undefined)).toEqual([
      true,
      false,
      false,
    ]);
  });

  it('注册表关掉 streamUsage 的模型不带它;流中途失败发 status error 与错误码', async () => {
    const strict = {
      id: '302',
      name: '302AI',
      baseUrl: 'https://api.302.ai/v1',
      apiKey: 'test-key',
      models: [
        {
          id: '302:strict',
          type: 'chat',
          contextSize: 8000,
          streamUsage: false,
        },
      ],
    };
    const bodies: Array<{ stream_options?: unknown; model?: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url, init) => {
        const body = JSON.parse((init as { body: string }).body) as {
          stream_options?: unknown;
          model?: string;
        };
        bodies.push(body);
        // 401 不重试:流式调用立刻以 error 收场(请求体里的 model 已去掉提供商前缀)
        if (body.model === 'chat') {
          return jsonError(401, {
            message: 'bad key',
            type: 'authentication_error',
          });
        }
        return sseResponse([chunkOf({ content: 'ok' }), chunkOf({}, 'stop')]);
      }),
    );
    const registry = {
      getProvider: vi.fn().mockReturnValue(strict),
      getModel: vi
        .fn()
        .mockImplementation((id: string) =>
          strict.models.find(x => x.id === id),
        ),
      getDefaultModel: vi.fn().mockReturnValue(strict.models[0]),
    } as unknown as ModelRegistryService;
    const provider = new LlmProvider(registry);
    await drain(
      await provider.chat(
        '302:strict',
        { messages: [] },
        new AbortController().signal,
      ),
    );
    expect(bodies[0]!.stream_options).toBeUndefined();
    await expect(
      drain(
        await provider.chat(
          '302:chat',
          { messages: [] },
          new AbortController().signal,
        ),
      ),
    ).rejects.toThrow();
    expect(calls.at(-1)).toMatchObject({
      kind: 'chat',
      status: 'error',
      errorCode: 'auth',
    });
  });
});
