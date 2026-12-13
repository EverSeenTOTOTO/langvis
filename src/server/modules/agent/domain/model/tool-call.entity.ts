import type { RunEvent } from '@/shared/types/events';
import type {
  AgentRunContext,
  ToolRunResult,
} from '../port/agent-run-context.port';
import type { ToolCallContext } from '../port/tool-call-context.port';
import type { LlmPort } from '@/server/shared/llm.port';
import { Entity } from '@/server/shared/ddd';
import type { Tool } from './tool.base';
import { classifyError } from '@/server/modules/agent/domain/errors/error-code';
import { PINNED_TOOLS } from '@/shared/constants';
import { wrapUntrusted } from '@/shared/utils';
import { cappedObservation, hintFromAction } from '../offload/offload-stub';

/** ToolCall — 一次工具调用的完整业务流程（聚合内实体）。 */
export class ToolCall extends Entity<string> {
  readonly toolName: string;
  readonly toolArgs: Record<string, unknown>;
  readonly startedAt: number;

  input: Record<string, unknown> = {};

  get signal(): AbortSignal {
    return this.ctx.signal;
  }
  get workDir(): string {
    return this.ctx.workDir;
  }
  get runId(): string {
    return this.ctx.run.runId;
  }
  get llm(): LlmPort {
    return this.ctx.llm;
  }

  #status: 'pending' | 'completed' | 'failed' = 'pending';
  #output?: unknown;
  /** 模型可见的 observation 定稿（写入时限流后可能只是桩）；缺省由 output 原样推出。 */
  #observation?: string;
  #error?: string;
  #completedAt?: number;

  private readonly ctx: AgentRunContext;
  private readonly tool: Tool;

  constructor(
    callId: string,
    tool: Tool,
    toolArgs: Record<string, unknown>,
    ctx: AgentRunContext,
  ) {
    super(callId);
    this.toolName = tool.id;
    this.tool = tool;
    this.toolArgs = toolArgs;
    this.ctx = ctx;
    this.startedAt = Date.now();
  }

  async *execute(): AsyncGenerator<RunEvent, ToolRunResult, void> {
    // 工具入参即 LLM 产出的 JSON 原样直用，不自动解析回对象。
    this.input = this.toolArgs;

    yield {
      type: 'tool_call',
      callId: this.id,
      toolName: this.toolName,
      toolArgs: this.input,
    };

    try {
      // 入参校验在 @tool 装饰器包好的 call 内完成（校验 + 替换 ctx.input），此处仅编排。
      const callCtx: ToolCallContext = {
        callId: this.id,
        input: this.input,
        signal: this.ctx.signal,
        workDir: this.ctx.workDir,
        conversationId: this.ctx.conversationId,
        llm: this.ctx.llm,
        auth: this.ctx.auth,
        run: this.ctx.run,
        interactive: this.ctx.interactive,
        runtimeConfig: this.ctx.config.runtimeConfig,
      };
      const output = yield* this.tool.call(callCtx);

      // 写入时限流：超限的产出全文落盘，回灌给模型的只剩桩——大内容从一开始就不进上下文。
      // tool_result 事件仍带全文（前端展示的真相）。
      this.complete(output, await this.observationFor(output));
      yield {
        type: 'tool_result',
        callId: this.id,
        toolName: this.toolName,
        output,
      };
    } catch (error) {
      const errMsg = (error as Error)?.message ?? String(error);
      this.fail(errMsg);
      yield {
        type: 'tool_error',
        callId: this.id,
        toolName: this.toolName,
        error: errMsg,
        code: classifyError(error),
      };
    }

    return { observation: this.observation, status: this.status };
  }

  get observation(): string {
    if (this.#status === 'failed') {
      return `Error executing tool "${this.toolName}": ${this.#error}`;
    }
    return this.#observation ?? this.rawObservation();
  }

  /** 未超限时的 observation：原文；untrusted 工具包一层标签。 */
  private rawObservation(): string {
    const raw =
      typeof this.#output === 'string'
        ? this.#output
        : JSON.stringify(this.#output);
    const untrusted = this.tool.config?.untrustedOutput === true;
    return untrusted ? wrapUntrusted(raw) : raw;
  }

  /** 写入时限流：结果超过 context.toolOutputCap 即全文落盘，模型只看到头部预览 + 取用指引。 */
  private async observationFor(output: unknown): Promise<string> {
    const raw = typeof output === 'string' ? output : JSON.stringify(output);
    const cap = this.ctx.config.runtimeConfig.context?.toolOutputCap;
    const untrusted = this.tool.config?.untrustedOutput === true;
    if (cap == null || raw.length <= cap || PINNED_TOOLS.has(this.toolName)) {
      return this.rawObservation();
    }
    const hint = hintFromAction({ tool: this.toolName, input: this.input });
    const ref = await this.ctx.cache.offload(this.ctx.workDir, raw, hint);
    return cappedObservation(raw, ref, hint, untrusted);
  }

  get duration(): number {
    return (this.#completedAt ?? Date.now()) - this.startedAt;
  }

  get status(): 'pending' | 'completed' | 'failed' {
    return this.#status;
  }

  private complete(output: unknown, observation?: string): void {
    this.#status = 'completed';
    this.#output = output;
    this.#observation = observation;
    this.#completedAt = Date.now();
  }

  private fail(error: string): void {
    this.#status = 'failed';
    this.#error = error;
    this.#completedAt = Date.now();
  }
}
