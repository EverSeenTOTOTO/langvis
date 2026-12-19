import type { Span } from '@opentelemetry/api';
import type { RunEvent } from '@/shared/types/events';
import type { ToolDigest } from '@/shared/types/conversation-event';
import { wrapUntrusted } from '@/shared/utils';
import {
  roughTokens,
  type ContextBudget,
} from '@/server/shared/context/budget';
import { meter, traceGen } from '@/server/utils/otel';
import type { CachePort } from '../port/cache.port';
import { cappedObservation, hintFromAction } from '../offload/offload-stub';
import type { Tool } from './tool.base';

// 工具产出的管线（每个 run 一个实例）：structure（转文本、untrusted 包装）→ cap（超限落盘留桩）→ digest（结构化摘要）→ report（span 与时延）。
// 前三段决定模型看到什么、日志记什么；内容审查、采集上报以后作为新的一段接在 report 之前。

const durationMs = meter.createHistogram('langvis.tool.duration_ms', {
  description: '工具调用时长（按工具与终态）',
  unit: 'ms',
});

type CapBudget = Pick<
  ContextBudget,
  'toolOutputTokens' | 'toolOutputCapChars' | 'stubPreviewChars'
>;

export class ToolOutputPipeline {
  constructor(
    private readonly cache: CachePort,
    private readonly budget: CapBudget,
  ) {}

  /** structure + cap：产出 → 模型可见的 observation。 */
  async observe(args: {
    tool: string;
    input: Record<string, unknown>;
    output: unknown;
    untrusted: boolean;
    workDir: string;
  }): Promise<string> {
    const raw =
      typeof args.output === 'string'
        ? args.output
        : JSON.stringify(args.output);
    const text = args.untrusted ? wrapUntrusted(raw) : raw;
    if (!this.overCap(raw)) return text;
    const hint = hintFromAction({ tool: args.tool, input: args.input });
    const ref = await this.cache.offload(args.workDir, raw, hint);
    return cappedObservation(
      raw,
      ref,
      hint,
      args.untrusted,
      this.budget.stubPreviewChars,
    );
  }

  /** 配置里给了字符上限就按字符判；否则按粗估 token 判（中日韩与英文一个字符的 token 数差好几倍，不能按字符一刀切）。 */
  private overCap(raw: string): boolean {
    const { toolOutputCapChars, toolOutputTokens } = this.budget;
    if (toolOutputCapChars != null) return raw.length > toolOutputCapChars;
    return toolOutputTokens != null && roughTokens(raw) > toolOutputTokens;
  }

  /** digest：工具自述的结构化摘要（执行账本的原料）；失败统一带 failed: true。 */
  digest(
    tool: Tool,
    input: Record<string, unknown>,
    result: { output?: unknown; error?: string },
  ): ToolDigest | undefined {
    return result.error === undefined
      ? tool.digest?.(input, result.output)
      : { failed: true, ...tool.digest?.(input, undefined, result.error) };
  }

  /** report：每次调用一个 span（批执行里的调用同样有），结束时记状态与时延。 */
  async *report<T>(
    toolName: string,
    call: AsyncGenerator<RunEvent, T, void>,
  ): AsyncGenerator<RunEvent, T, void> {
    const started = Date.now();
    const outcome = { status: 'failed' };
    try {
      return yield* traceGen(
        'tool.call',
        { 'tool.name': toolName },
        async function* (span: Span) {
          const value = yield* call;
          outcome.status = 'completed';
          span.setAttribute('tool.status', 'completed');
          return value;
        },
      );
    } finally {
      durationMs.record(Date.now() - started, {
        'tool.name': toolName,
        'tool.status': outcome.status,
      });
    }
  }
}
