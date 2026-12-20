import type { RunEvent } from '@/shared/types/events';
import type {
  AgentRunContext,
  ToolRunResult,
} from '../port/agent-run-context.port';
import type { ToolCallContext } from '../port/tool-call-context.port';
import type { LlmPort } from '@/server/shared/llm.port';
import { Entity } from '@/server/shared/ddd';
import type { Tool } from './tool.base';
import {
  classifyError,
  toolFailureCategory,
  toolFailureLevel,
} from '@/server/modules/agent/domain/errors/error-code';
import { recordErr } from '@/server/utils/record-err';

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
      // 入参校验在 @tool 装饰器包好的 call 内完成（校验 + 替换 ctx.input），此处只做编排：
      // report（span）包住工具自己的事件流；产出再经 observe（structure + cap）定稿为 observation。
      const callCtx: ToolCallContext = {
        callId: this.id,
        input: this.input,
        signal: this.ctx.signal,
        workDir: this.ctx.workDir,
        conversationId: this.ctx.conversationId,
        llm: this.ctx.llm,
        auth: this.ctx.auth,
        run: this.ctx.run,
        usagePool: this.ctx.usagePool,
        runtimeConfig: this.ctx.config.runtimeConfig,
      };
      this.#output = yield* this.ctx.pipeline.report(
        this.toolName,
        this.tool.call(callCtx),
      );
      // 写入时限流：超限的产出全文落盘，回灌给模型的只剩桩——大内容从一开始就不进上下文。
      // tool_result 事件仍带全文（前端展示的真相）。
      const observation = await this.ctx.pipeline.observe({
        tool: this.toolName,
        input: this.input,
        output: this.#output,
        untrusted: this.tool.config?.untrustedOutput === true,
        workDir: this.workDir,
      });
      this.complete(observation);
      yield {
        type: 'tool_result',
        callId: this.id,
        toolName: this.toolName,
        output: this.#output,
      };
    } catch (error) {
      const errMsg = (error as Error)?.message ?? String(error);
      const code = classifyError(error);
      const category = toolFailureCategory(error, this.ctx.signal.aborted);
      // 失败节点必有日志（spec §5.5）：这里持有错误对象，堆栈只能从这里来；记录器只补没人记的。
      recordErr(
        'tool',
        error,
        {
          callId: this.id,
          tool: this.toolName,
          code,
          category,
          durationMs: this.duration,
        },
        { level: toolFailureLevel(category) },
      );
      this.fail(errMsg);
      yield {
        type: 'tool_error',
        callId: this.id,
        toolName: this.toolName,
        error: errMsg,
        code,
        category,
      };
    }

    // 摘要：成功时由工具自述（如 bash 的 {cmd, exitCode}），失败时统一带 failed: true——执行账本的原料。
    const digest = this.ctx.pipeline.digest(
      this.tool,
      this.input,
      this.#error === undefined
        ? { output: this.#output }
        : { error: this.#error },
    );
    return {
      observation: this.observation,
      status: this.status,
      output: this.#output,
      ...(digest && { digest }),
    };
  }

  get observation(): string {
    if (this.#status === 'failed') {
      return `Error executing tool "${this.toolName}": ${this.#error}`;
    }
    return this.#observation!;
  }

  get duration(): number {
    return (this.#completedAt ?? Date.now()) - this.startedAt;
  }

  get status(): 'pending' | 'completed' | 'failed' {
    return this.#status;
  }

  private complete(observation: string): void {
    this.#status = 'completed';
    this.#observation = observation;
    this.#completedAt = Date.now();
  }

  private fail(error: string): void {
    this.#status = 'failed';
    this.#error = error;
    this.#completedAt = Date.now();
  }
}
