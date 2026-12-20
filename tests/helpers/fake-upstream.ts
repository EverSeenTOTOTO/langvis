import http from 'node:http';
import type { AddressInfo } from 'node:net';

// OpenAI 兼容的假上游:按脚本逐轮出流,支持保持、断流、半截 JSON、挂死等故障注入;
// 非流式请求(压缩快照)走独立的 contents 队列。供 e2e/多实例测试把服务端指过来(LANGVIS_PROVIDERS_CONFIG)。

export interface FakeTurn {
  /** 流式正文分片;缺省 = 一段可直接完成的 response_user 信封。 */
  chunks?: string[];
  /** 首片前的等待(给客户端留出挂流/断连/取消的窗口)。 */
  holdMs?: number;
  /** 分片间隔。 */
  gapMs?: number;
  /** 发完若干净片、等它送达后直接断开连接(上游断流)。 */
  cutAfter?: number;
  /** 发完若干净片、等它送达后写半截 JSON 再断开(7.9)。 */
  cutMidJsonAfter?: number;
}

export const DONE_ENVELOPE = [
  '<tool_call>\n  <tool>response_user</tool>\n  <input>\n    <message>ok</message>\n  </input>\n</tool_call>',
];

/** 写片后到断开之间的停顿:让这一片真正送达客户端(紧挨着断开会被内核 reset,客户端一片也收不到);留足余量。 */
const CUT_SETTLE_MS = 150;

/** 默认聊天模型(fake:chat)的窗口;预算随它推导,测试按它取期望值。 */
export const CHAT_WINDOW = 128_000;

const chunk = (content: string, finish: string | null = null) =>
  `data: ${JSON.stringify({
    id: 'chatcmpl_fake',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'fake-chat',
    choices: [
      { index: 0, delta: content ? { content } : {}, finish_reason: finish },
    ],
  })}\n\n`;

const STALL = { stall: true } as const;
type ServedTurn = FakeTurn & { stall?: boolean };

const usagePayload = (u: NonNullable<FakeUpstream['reportUsage']>) => ({
  prompt_tokens: u.promptTokens,
  completion_tokens: u.completionTokens,
  total_tokens: u.promptTokens + u.completionTokens,
  ...(u.cachedTokens !== null && {
    prompt_tokens_details: { cached_tokens: u.cachedTokens },
  }),
});

/** 非流式请求(stream:false,如压缩快照)的脚本:正文与首字节前的等待。 */
export interface FakeContent {
  /** 返回的正文;缺省 'SNAPSHOT'。 */
  content?: string;
  holdMs?: number;
}

export class FakeUpstream {
  readonly turns: FakeTurn[] = [];
  /** 非流式请求依次出这一列,耗尽后回缺省正文;不与 turns 共用队列。 */
  readonly contents: FakeContent[] = [];
  readonly requests: Array<{
    model: string;
    stream: boolean;
    /** 请求是否带了 stream_options.include_usage(服务商用量的开关)。 */
    streamOptions: boolean;
    messages: Array<{ role: string; content: string }>;
  }> = [];
  private server: http.Server | undefined;
  private port = 0;
  /** 挂死模式:每个请求都不出片(靠客户端超时)。不消耗 turns——重试的请求同样挂住。 */
  stall = false;
  /** 接下来 N 个请求直接回 HTTP 错误(不消耗 turns):首片前瞬时失败的透明重试用例。 */
  failNext: {
    times: number;
    status: number;
    headers?: Record<string, string>;
  } | null = null;
  /** 服务商回报用量:带了 stream_options 的流式请求在末块附带 usage,非流式响应也带;空 = 不回报。 */
  reportUsage: {
    promptTokens: number;
    completionTokens: number;
    cachedTokens: number | null;
  } | null = null;
  /** 不认 stream_options 的服务商:带它的请求回 400(客户端应自动回退、去掉它重发)。 */
  rejectStreamOptions = false;
  /** 在途等待(hold/gap):stop 时清掉,免得长等待拖住测试进程退出。 */
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();

  private sleep(ms: number): Promise<void> {
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.timers.delete(timer);
        resolve();
      }, ms);
      this.timers.add(timer);
    });
  }

  async start(): Promise<void> {
    this.server = http.createServer((req, res) => {
      void this.handle(req, res);
    });
    await new Promise<void>(resolve =>
      this.server!.listen(0, '127.0.0.1', resolve),
    );
    this.port = (this.server.address() as AddressInfo).port;
  }

  async stop(): Promise<void> {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.server?.closeAllConnections();
    await new Promise<void>(resolve => this.server?.close(() => resolve()));
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}/v1`;
  }

  /** 指向本假上游的 providers.json,写到临时文件供 LANGVIS_PROVIDERS_CONFIG 使用。 */
  providersConfig(
    opts: { smallModel?: { contextSize: number } } = {},
  ): unknown {
    return [
      {
        id: 'fake',
        name: 'fake',
        baseUrl: this.baseUrl,
        apiKey: 'test',
        models: [
          {
            id: 'chat',
            name: 'Fake Chat',
            type: 'chat',
            contextSize: CHAT_WINDOW,
            primary: true,
          },
          ...(opts.smallModel
            ? [
                {
                  id: 'small',
                  name: 'Fake Small',
                  type: 'chat',
                  contextSize: opts.smallModel.contextSize,
                },
              ]
            : []),
        ],
      },
    ];
  }

  private async handle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
  ): Promise<void> {
    if (req.method !== 'POST' || !req.url?.endsWith('/chat/completions')) {
      res.writeHead(404).end();
      return;
    }
    const body = await readJson(req);
    const streamOptions =
      (body.stream_options as { include_usage?: boolean } | undefined)
        ?.include_usage === true;
    this.requests.push({
      model: String(body.model ?? ''),
      stream: body.stream !== false,
      streamOptions,
      messages: (body.messages ?? []) as never,
    });
    const gone = () => res.destroyed || res.socket?.destroyed === true;
    if (this.rejectStreamOptions && streamOptions) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          error: {
            message:
              'Unrecognized request argument supplied: stream_options (unknown parameter)',
            type: 'invalid_request_error',
            param: 'stream_options',
            code: 'unknown_parameter',
          },
        }),
      );
      return;
    }
    if (this.failNext && this.failNext.times > 0) {
      this.failNext.times -= 1;
      res.writeHead(this.failNext.status, {
        'Content-Type': 'application/json',
        ...this.failNext.headers,
      });
      res.end(
        JSON.stringify({
          error: { message: 'overloaded', type: 'server_error' },
        }),
      );
      return;
    }
    if (body.stream === false) {
      const scripted = this.contents.shift() ?? {};
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const send = () => {
        if (gone()) return;
        res.end(
          JSON.stringify({
            id: 'chatcmpl_fake',
            object: 'chat.completion',
            created: 1,
            model: String(body.model ?? ''),
            choices: [
              {
                index: 0,
                message: {
                  role: 'assistant',
                  content: scripted.content ?? 'SNAPSHOT',
                },
                finish_reason: 'stop',
              },
            ],
            ...(this.reportUsage && { usage: usagePayload(this.reportUsage) }),
          }),
        );
      };
      if (scripted.holdMs) void this.sleep(scripted.holdMs).then(send);
      else send();
      return;
    }
    const turn: ServedTurn = this.stall ? STALL : (this.turns.shift() ?? {});

    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });

    try {
      if (turn.stall) return; // 挂死:不出片,等客户端超时
      if (turn.holdMs) await this.sleep(turn.holdMs);
      if (gone()) return;
      const chunks = turn.chunks ?? DONE_ENVELOPE;
      for (let i = 0; i < chunks.length; i++) {
        if (i > 0 && turn.gapMs) await this.sleep(turn.gapMs);
        if (gone()) return;
        res.write(chunk(chunks[i]!));
        if (turn.cutAfter === i + 1 || turn.cutMidJsonAfter === i + 1) {
          await this.sleep(CUT_SETTLE_MS);
          if (turn.cutMidJsonAfter === i + 1) {
            res.write('data: {"id":"chatcmpl_fake","choices":[{"delta":{"con');
          }
          res.socket?.destroy();
          return;
        }
      }
      res.write(chunk('', 'stop'));
      // 服务商回报用量在最后一块(choices 为空),只在请求带了 stream_options 时有——与 OpenAI 一致。
      if (streamOptions && this.reportUsage) {
        res.write(
          `data: ${JSON.stringify({
            id: 'chatcmpl_fake',
            object: 'chat.completion.chunk',
            created: 1,
            model: 'fake-chat',
            choices: [],
            usage: usagePayload(this.reportUsage),
          })}\n\n`,
        );
      }
      res.write('data: [DONE]\n\n');
      res.end();
    } catch {
      res.destroy();
    }
  }
}

function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise(resolve => {
    let raw = '';
    req.on('data', d => (raw += d.toString()));
    req.on('end', () => {
      try {
        resolve(JSON.parse(raw) as Record<string, unknown>);
      } catch {
        resolve({});
      }
    });
  });
}
