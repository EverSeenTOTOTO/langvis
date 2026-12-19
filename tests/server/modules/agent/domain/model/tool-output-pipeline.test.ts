import { describe, it, expect, vi, afterAll } from 'vitest';
import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  BasicTracerProvider,
  SimpleSpanProcessor,
  InMemorySpanExporter,
} from '@opentelemetry/sdk-trace-base';
import type { RunEvent } from '@/shared/types/events';
import type { CachePort } from '@/server/modules/agent/domain/port/cache.port';
import type { Tool } from '@/server/modules/agent/domain/model/tool.base';
import { contextBudget } from '@/server/shared/context/budget';

// 工具产出管线:observe(structure + cap)决定模型看到什么,digest 产出账本原料,report 给每次调用一个 span。

// otel.ts 在模块加载时取 tracer:先注册 provider,再动态加载被测模块。
const exporter = new InMemorySpanExporter();
const provider = new BasicTracerProvider({
  spanProcessors: [new SimpleSpanProcessor(exporter)],
});
trace.setGlobalTracerProvider(provider);
context.setGlobalContextManager(new AsyncLocalStorageContextManager());

const { ToolOutputPipeline } = await import(
  '@/server/modules/agent/domain/model/tool-output-pipeline'
);

afterAll(async () => {
  await provider.forceFlush();
  await provider.shutdown();
});

/** 不限流：context 配成 null。 */
const uncapped = () => contextBudget(32_000, null);

const cache = () =>
  ({
    offload: vi.fn(async () => ({
      $cached: '.langvis/offload/bash-ls__fc_1',
      $size: 5000,
      $preview: '',
    })),
  }) as unknown as CachePort;

const call = (events: RunEvent[], value?: unknown) =>
  (async function* (): AsyncGenerator<RunEvent, unknown, void> {
    for (const e of events) yield e;
    return value;
  })();

async function drain<T>(gen: AsyncGenerator<RunEvent, T, void>) {
  const events: RunEvent[] = [];
  for (;;) {
    const r = await gen.next();
    if (r.done) return { events, value: r.value };
    events.push(r.value);
  }
}

describe('ToolOutputPipeline.observe', () => {
  it('字符串原样、对象转 JSON;untrusted 工具包一层标签', async () => {
    const pipeline = new ToolOutputPipeline(cache(), uncapped());
    expect(
      await pipeline.observe({
        tool: 'bash',
        input: {},
        output: 'plain',
        untrusted: false,
        workDir: '/tmp/w',
      }),
    ).toBe('plain');
    expect(
      await pipeline.observe({
        tool: 'bash',
        input: {},
        output: { key: 'value' },
        untrusted: false,
        workDir: '/tmp/w',
      }),
    ).toBe('{"key":"value"}');
    expect(
      await pipeline.observe({
        tool: 'web_fetch',
        input: {},
        output: '<script>1</script>',
        untrusted: true,
        workDir: '/tmp/w',
      }),
    ).toBe('<untrusted_content>\n<script>1</script>\n</untrusted_content>');
  });

  it('超过上限 → 全文落盘,模型只看到预览与指引;等于上限或没设上限则不桩', async () => {
    const store = cache();
    const pipeline = new ToolOutputPipeline(store, {
      ...uncapped(),
      toolOutputCapChars: 10,
    });
    const body = 'y'.repeat(5000);
    const observation = await pipeline.observe({
      tool: 'bash',
      input: { command: 'ls -la' },
      output: body,
      untrusted: false,
      workDir: '/tmp/w',
    });
    expect(store.offload).toHaveBeenCalledWith('/tmp/w', body, 'bash-ls');
    expect(observation).toContain(
      '[offloaded to file .langvis/offload/bash-ls__fc_1]',
    );
    expect(observation.length).toBeLessThan(2500);

    const untouched = new ToolOutputPipeline(store, {
      ...uncapped(),
      toolOutputCapChars: 10,
    });
    expect(
      await untouched.observe({
        tool: 'bash',
        input: {},
        output: 'x'.repeat(10),
        untrusted: false,
        workDir: '/tmp/w',
      }),
    ).toBe('x'.repeat(10));
    expect(
      await new ToolOutputPipeline(store, uncapped()).observe({
        tool: 'bash',
        input: {},
        output: body,
        untrusted: false,
        workDir: '/tmp/w',
      }),
    ).toBe(body);
    expect(store.offload).toHaveBeenCalledTimes(1);
  });
});

describe('ToolOutputPipeline.observe —— 没配字符上限时按粗估 token 判定', () => {
  it('同样 2000 字符:中文约 2200 token 超过 8k 窗口的 600 上限被落盘,英文约 500 token 原样放过', async () => {
    const store = cache();
    const pipeline = new ToolOutputPipeline(store, contextBudget(8192));
    const observe = (output: string) =>
      pipeline.observe({
        tool: 'bash',
        input: {},
        output,
        untrusted: false,
        workDir: '/tmp/w',
      });

    expect(await observe('a'.repeat(2000))).toBe('a'.repeat(2000));

    const stub = await observe('中'.repeat(2000));
    expect(store.offload).toHaveBeenCalledTimes(1);
    expect(stub).toContain('[offloaded to file');
    // 预览长度来自预算:8k 窗口下是 450 字符,加落盘指引
    expect(stub.length).toBeLessThan(450 + 400);
    expect(stub).not.toContain('中'.repeat(451));
  });

  it('1M 窗口:同样的中文产出远低于上限,不落盘', async () => {
    const store = cache();
    const pipeline = new ToolOutputPipeline(store, contextBudget(1_000_000));
    const body = '中'.repeat(2000);
    expect(
      await pipeline.observe({
        tool: 'bash',
        input: {},
        output: body,
        untrusted: false,
        workDir: '/tmp/w',
      }),
    ).toBe(body);
    expect(store.offload).not.toHaveBeenCalled();
  });
});

describe('ToolOutputPipeline.digest', () => {
  const tool = (digest?: Tool['digest']) =>
    ({ id: 'bash', config: {}, digest }) as unknown as Tool;

  it('成功取工具自述;失败带 failed: true;工具没实现则没有摘要', () => {
    const pipeline = new ToolOutputPipeline(cache(), uncapped());
    const digestOf = vi.fn((_input, output?: unknown) => ({
      exitCode: (output as { exitCode: number } | undefined)?.exitCode,
    }));
    expect(
      pipeline.digest(
        tool(digestOf as Tool['digest']),
        { command: 'ls' },
        {
          output: { exitCode: 1 },
        },
      ),
    ).toEqual({ exitCode: 1 });
    expect(
      pipeline.digest(
        tool(digestOf as Tool['digest']),
        { command: 'ls' },
        {
          error: 'boom',
        },
      ),
    ).toEqual({ failed: true });
    expect(pipeline.digest(tool(), {}, { output: 'x' })).toBeUndefined();
  });
});

describe('ToolOutputPipeline.report', () => {
  it('每次调用一个 tool.call span(带工具名与终态);工具自己的事件原样透出', async () => {
    exporter.reset();
    const pipeline = new ToolOutputPipeline(cache(), uncapped());
    const progress: RunEvent = {
      type: 'tool_progress',
      callId: 'tc_1',
      data: { text: 'half' },
    };

    const { events, value } = await drain(
      pipeline.report('bash', call([progress], { exitCode: 0 })),
    );

    expect(events).toEqual([progress]);
    expect(value).toEqual({ exitCode: 0 });
    const [span, ...rest] = exporter.getFinishedSpans();
    expect(rest).toEqual([]);
    expect(span!.name).toBe('tool.call');
    expect(span!.attributes).toMatchObject({
      'tool.name': 'bash',
      'tool.status': 'completed',
    });
  });

  it('工具抛错:异常上抛、span 记为出错,状态保持 failed', async () => {
    exporter.reset();
    const pipeline = new ToolOutputPipeline(cache(), uncapped());
    const failing = (async function* (): AsyncGenerator<RunEvent, never, void> {
      throw new Error('tool exploded');
    })();

    await expect(drain(pipeline.report('bash', failing))).rejects.toThrow(
      'tool exploded',
    );
    const [span] = exporter.getFinishedSpans();
    expect(span!.attributes?.['tool.status']).toBeUndefined();
    expect(span!.status.code).toBe(2);
  });
});
