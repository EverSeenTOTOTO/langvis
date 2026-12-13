import {
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError,
} from 'openai';
import type { LlmStreamChunk } from '@/server/shared/llm.port';
import { describe, it, expect, vi, afterAll } from 'vitest';
import {
  LLM_MAX_TRANSPARENT_RETRIES,
  backoffDelayMs,
  classifyLlmFailure,
  decideLlmRetry,
  withRetry,
  withStreamRetry,
} from '@/server/infrastructure/llm/llm-retry';

// 透明重试策略:只重发"这次请求等于没发生过"的瞬时失败;超时、调用方放弃、上游否决一律直接上抛。

const live = new AbortController().signal;

const httpError = (status?: number, headers?: Headers) =>
  new APIError(status, undefined, 'boom', headers);

/** SDK 之外手工拼的响应错误:headers 是普通对象(另一种合法形状)。 */
const flatHttpError = (status: number, headers: Record<string, string>) =>
  Object.assign(new Error('boom'), { status, headers });

describe('classifyLlmFailure', () => {
  it('调用方放弃与超时不是瞬时故障', () => {
    const aborted = new AbortController();
    aborted.abort();
    expect(classifyLlmFailure(httpError(503), aborted.signal)).toBe('aborted');
    expect(classifyLlmFailure(new APIUserAbortError(), live)).toBe('aborted');
    expect(classifyLlmFailure(new APIConnectionTimeoutError(), live)).toBe(
      'timeout',
    );
    expect(classifyLlmFailure(new Error('Body Timeout Error'), live)).toBe(
      'timeout',
    );
  });

  it('瞬时失败:连接失败、408、429、5xx、上游明说可重试', () => {
    expect(
      classifyLlmFailure(
        new APIConnectionError({ message: 'Connection error.' }),
        live,
      ),
    ).toBe('connection');
    expect(classifyLlmFailure(new TypeError('terminated'), live)).toBe(
      'connection',
    );
    expect(classifyLlmFailure(httpError(408), live)).toBe('connection');
    expect(classifyLlmFailure(httpError(429), live)).toBe('rate_limited');
    expect(classifyLlmFailure(httpError(503), live)).toBe('server');
    expect(
      classifyLlmFailure(
        httpError(418, new Headers({ 'x-should-retry': 'true' })),
        live,
      ),
    ).toBe('connection');
  });

  it('不重试:其余 4xx、上游明说不许、无状态的非传输层错误', () => {
    for (const status of [400, 401, 403, 404]) {
      expect(classifyLlmFailure(httpError(status), live)).toBe('rejected');
    }
    expect(
      classifyLlmFailure(
        httpError(429, new Headers({ 'x-should-retry': 'false' })),
        live,
      ),
    ).toBe('rejected');
    expect(
      classifyLlmFailure(
        httpError(503, new Headers({ 'x-should-retry': 'false' })),
        live,
      ),
    ).toBe('rejected');
    expect(
      classifyLlmFailure(
        flatHttpError(429, { 'x-should-retry': 'false' }),
        live,
      ),
    ).toBe('rejected');
    expect(classifyLlmFailure(new TypeError('x is not a function'), live)).toBe(
      'rejected',
    );
    expect(classifyLlmFailure('boom', live)).toBe('rejected');
  });
});

describe('decideLlmRetry', () => {
  it('瞬时失败给出重发信息:次数、归类、状态码与退避 1s/2s/4s', () => {
    expect(decideLlmRetry(httpError(503), live, 0)).toMatchObject({
      attempt: 1,
      max: LLM_MAX_TRANSPARENT_RETRIES,
      code: 'server',
      status: 503,
      delayMs: 1000,
      message: '503 boom',
    });
    expect(decideLlmRetry(httpError(429), live, 1)).toMatchObject({
      attempt: 2,
      code: 'rate_limited',
      delayMs: 2000,
    });
    expect(decideLlmRetry(httpError(429), live, 2)).toMatchObject({
      attempt: 3,
      delayMs: 4000,
    });
    expect(backoffDelayMs(3)).toBe(8000);
  });

  it('次数用完 / 非瞬时失败 → 不重发', () => {
    expect(
      decideLlmRetry(httpError(503), live, LLM_MAX_TRANSPARENT_RETRIES),
    ).toBeUndefined();
    expect(
      decideLlmRetry(new APIConnectionTimeoutError(), live, 0),
    ).toBeUndefined();
    expect(decideLlmRetry(httpError(400), live, 0)).toBeUndefined();
  });

  it('遵守 Retry-After,但不让作业槽位干等:单次等待封顶 5s,短于退避则按退避', () => {
    expect(
      decideLlmRetry(
        httpError(429, new Headers({ 'retry-after': '30' })),
        live,
        0,
      )?.delayMs,
    ).toBe(5000);
    expect(
      decideLlmRetry(flatHttpError(429, { 'retry-after': '30' }), live, 0)
        ?.delayMs,
    ).toBe(5000);
    expect(
      decideLlmRetry(
        httpError(429, new Headers({ 'retry-after': '1' })),
        live,
        2,
      )?.delayMs,
    ).toBe(4000);
    const soon = new Date(Date.now() + 3000).toUTCString();
    const wait = decideLlmRetry(
      httpError(503, new Headers({ 'retry-after': soon })),
      live,
      0,
    )?.delayMs;
    expect(wait).toBeGreaterThanOrEqual(2000);
    expect(wait).toBeLessThanOrEqual(3000);
  });
});

// 退避等待即时到期(策略只关心"等多久",数值由 decideLlmRetry 的用例钉住)。
const skipDelays = () =>
  vi.spyOn(globalThis, 'setTimeout').mockImplementation((cb: TimerHandler) => {
    queueMicrotask(() => (cb as () => void)());
    return 0 as never;
  });

describe('withStreamRetry', () => {
  skipDelays();

  it('首片前的瞬时失败:重发前先下行重试信号,成功后正常流式返回', async () => {
    let calls = 0;
    const makeAttempt = () =>
      (async function* () {
        calls++;
        if (calls < 3) throw httpError(503);
        yield 'he';
        yield 'llo';
        return 'hello';
      })();
    const onRetry = vi.fn();
    const out: LlmStreamChunk[] = [];
    let ret = '';
    const iter = withStreamRetry(makeAttempt, live, onRetry);
    for (;;) {
      const r = await iter.next();
      if (r.done) {
        ret = r.value;
        break;
      }
      out.push(r.value);
    }
    expect(out).toEqual([
      {
        upstreamRetry: expect.objectContaining({ attempt: 1, code: 'server' }),
      },
      {
        upstreamRetry: expect.objectContaining({ attempt: 2, code: 'server' }),
      },
      'he',
      'llo',
    ]);
    expect(ret).toBe('hello');
    expect(calls).toBe(3);
    expect(onRetry).toHaveBeenCalledTimes(2);
  });

  it('已产出首片后的失败不重试（无法透明重放）', async () => {
    let calls = 0;
    const make = () =>
      (async function* () {
        calls++;
        yield 'par';
        throw httpError(500);
      })();
    const iter = withStreamRetry(make, live);
    const chunks: LlmStreamChunk[] = [];
    await expect(
      (async () => {
        for (;;) {
          const r = await iter.next();
          if (r.done) return r.value;
          chunks.push(r.value);
        }
      })(),
    ).rejects.toThrow('boom');
    expect(chunks).toEqual(['par']);
    expect(calls).toBe(1);
  });

  it('超时不重试:等多久由请求超时一处决定,重发只会把这笔钱再花一次', async () => {
    let calls = 0;
    const make = () =>
      (async function* () {
        calls++;
        throw new APIConnectionTimeoutError();
      })();
    const onRetry = vi.fn();
    const iter = withStreamRetry(make, live, onRetry);
    await expect(iter.next()).rejects.toThrow('timed out');
    expect(calls).toBe(1);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it('调用方已放弃（signal 已 abort）→ 不是故障:不重试、不报重试遥测', async () => {
    let calls = 0;
    const controller = new AbortController();
    const make = () =>
      (async function* () {
        calls++;
        controller.abort();
        throw new APIUserAbortError();
      })();
    const onRetry = vi.fn();
    const iter = withStreamRetry(make, controller.signal, onRetry);
    await expect(iter.next()).rejects.toThrow('aborted');
    expect(calls).toBe(1);
    expect(onRetry).not.toHaveBeenCalled();
  });

  it('重试耗尽（达上限）后抛最后错误;此前每次重发都下过一个信号', async () => {
    let calls = 0;
    const make = () =>
      (async function* () {
        calls++;
        throw httpError(429);
      })();
    const iter = withStreamRetry(make, live);
    const signals: LlmStreamChunk[] = [];
    await expect(
      (async () => {
        for (;;) {
          const r = await iter.next();
          if (r.done) return r.value;
          signals.push(r.value);
        }
      })(),
    ).rejects.toThrow('boom');
    expect(calls).toBe(LLM_MAX_TRANSPARENT_RETRIES + 1);
    expect(signals).toHaveLength(LLM_MAX_TRANSPARENT_RETRIES);
  });

  it('不可重试错误直接上抛（单次调用）', async () => {
    let calls = 0;
    const make = () =>
      (async function* () {
        calls++;
        throw httpError(401);
      })();
    const iter = withStreamRetry(make, live);
    await expect(iter.next()).rejects.toThrow('boom');
    expect(calls).toBe(1);
  });

  it('abort 打断退避等待', async () => {
    const controller = new AbortController();
    const make = () =>
      (async function* () {
        throw httpError(503);
      })();
    const iter = withStreamRetry(make, controller.signal);
    const p = iter.next();
    controller.abort();
    await expect(p).rejects.toThrow();
  });
});

describe('withRetry（非流式:结果原子,同款策略）', () => {
  skipDelays();

  it('瞬时失败重试到成功;超时不重试', async () => {
    let calls = 0;
    const flaky = async () => {
      calls++;
      if (calls < 2) throw httpError(503);
      return 'ok';
    };
    await expect(withRetry(flaky, live)).resolves.toBe('ok');
    expect(calls).toBe(2);

    calls = 0;
    const stalled = async () => {
      calls++;
      throw new APIConnectionTimeoutError();
    };
    await expect(withRetry(stalled, live)).rejects.toThrow('timed out');
    expect(calls).toBe(1);
  });
});

afterAll(() => vi.restoreAllMocks());
