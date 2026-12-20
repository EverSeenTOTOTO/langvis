import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Logger from '@/server/utils/logger';
import { normalizeErr, recordErr } from '@/server/utils/record-err';
import { signals, type SignalMap } from '@/server/shared/signal';
import { TraceContext } from '@/server/utils/trace-context';
import { toolFailureLevel } from '@/server/modules/agent/domain/errors/error-code';

// 失败日志统一入口：错误归一化、节点键并列、追踪标识自动带、log.failure 让记录器能核对。
const failures: SignalMap['log.failure'][] = [];
let off: () => void;

beforeEach(() => {
  failures.length = 0;
  off = signals.on('log.failure', f => failures.push(f));
  vi.spyOn(Logger, 'error').mockImplementation(() => undefined);
  vi.spyOn(Logger, 'warn').mockImplementation(() => undefined);
});
afterEach(() => {
  off();
  vi.restoreAllMocks();
});

describe('normalizeErr', () => {
  it('Error：name / message / code / status 带上，堆栈截到上限并报余下条数', () => {
    const deep = new Error('db gone');
    deep.stack = Array.from({ length: 40 }, (_, i) => `at frame${i}()`).join(
      '\n',
    );
    const r = normalizeErr(
      Object.assign(deep, { code: 'ECONNRESET', status: 503 }),
    );
    expect(r).toMatchObject({
      name: 'Error',
      message: 'db gone',
      code: 'ECONNRESET',
      status: 503,
    });
    const lines = r.stack!.split('\n');
    expect(lines).toHaveLength(21);
    expect(lines.at(-1)).toMatch(/… \(\+20 more\)/);
  });

  it('服务商错误体（OpenAI SDK 形态）：error 字段进 details，cause 只留 name/message', () => {
    const cause = new Error('socket hang up');
    const r = normalizeErr({
      name: 'APIError',
      message: '429 Too Many Requests',
      status: 429,
      error: { message: 'rate limited', type: 'rate_limit_error' },
      cause,
    });
    expect(r).toMatchObject({
      name: 'APIError',
      message: '429 Too Many Requests',
      status: 429,
      details: { message: 'rate limited', type: 'rate_limit_error' },
      cause: { name: 'Error', message: 'socket hang up' },
      stack: null,
      code: null,
    });
  });

  it('裸字符串与无 message 的对象都有 message 可读', () => {
    expect(normalizeErr('plain text')).toMatchObject({
      message: 'plain text',
      stack: null,
      details: null,
    });
    expect(normalizeErr({ foo: 1 })).toMatchObject({ message: '{"foo":1}' });
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(normalizeErr(circular).message).toBe('[object Object]');
  });
});

describe('recordErr', () => {
  it('默认 error 级：source 与 scope 标出层，节点键与归一化错误并列，traceId 自动带', () => {
    const err = new Error('Command exited 1');
    TraceContext.run({ traceId: 'req_1' }, () =>
      recordErr('tool', err, {
        callId: 'tc_1',
        tool: 'bash',
        category: 'execution',
      }),
    );
    expect(Logger.error).toHaveBeenCalledWith(
      'Tool call failed: Command exited 1',
      {
        source: 'tool',
        scope: 'tool',
        callId: 'tc_1',
        tool: 'bash',
        category: 'execution',
        error: expect.objectContaining({
          name: 'Error',
          message: 'Command exited 1',
          stack: expect.stringContaining('record-err.test.ts'),
        }),
      },
    );
    expect(failures).toEqual([
      {
        scope: 'tool',
        level: 'error',
        runId: null,
        callId: 'tc_1',
      },
    ]);
  });

  it('warn 级与 runId 透传：没有请求上下文时取 meta.runId，调用方传的 error 字段不覆盖归一化结果', () => {
    recordErr(
      'job',
      new Error('worker lease expired'),
      { jobId: 'job_9', runId: 'run_9', error: 'not this' },
      { level: 'warn' },
    );
    expect(Logger.warn).toHaveBeenCalledWith(
      'Job failed: worker lease expired',
      expect.objectContaining({
        scope: 'job',
        jobId: 'job_9',
        error: expect.objectContaining({ message: 'worker lease expired' }),
      }),
    );
    expect(Logger.error).not.toHaveBeenCalled();
    expect(failures[0]).toMatchObject({
      scope: 'job',
      level: 'warn',
      runId: 'run_9',
    });
  });

  it('runId 优先取当前运行上下文（子运行绑定的分支）', () => {
    TraceContext.run({ traceId: 'req_2', runId: 'run_ctx' }, () =>
      recordErr('run', 'boom'),
    );
    expect(failures[0]!.runId).toBe('run_ctx');
    expect(Logger.error).toHaveBeenCalledWith(
      'Run failed: boom',
      expect.objectContaining({ scope: 'run' }),
    );
  });
});

describe('toolFailureLevel', () => {
  it('执行失败与超时是 error；参数不合法、被拒、取消是 warn', () => {
    expect(toolFailureLevel('execution')).toBe('error');
    expect(toolFailureLevel('timeout')).toBe('error');
    expect(toolFailureLevel('invalid_input')).toBe('warn');
    expect(toolFailureLevel('denied')).toBe('warn');
    expect(toolFailureLevel('cancelled')).toBe('warn');
    expect(toolFailureLevel(undefined)).toBe('error');
  });
});
