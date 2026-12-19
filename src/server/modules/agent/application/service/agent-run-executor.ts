import { ModuleRef } from '@nestjs/core';
import { AgentRun } from '@/server/modules/agent/domain/model/agent-run.entity';
import { ToolCall } from '@/server/modules/agent/domain/model/tool-call.entity';
import { ToolOutputPipeline } from '@/server/modules/agent/domain/model/tool-output-pipeline';
import { contextBudget } from '@/server/shared/context/budget';
import { MODEL_REGISTRY_PORT } from '@/server/infrastructure/model-registry/model-registry.port';
import type { ModelRegistryPort } from '@/server/infrastructure/model-registry/model-registry.port';
import type { Hook } from '@/server/modules/agent/domain/model/hook';
import type {
  AgentRunContext,
  LaunchParams,
  ToolExecutor,
  ToolRunResult,
} from '@/server/modules/agent/domain/port/agent-run-context.port';
import type { CachePort } from '@/server/modules/agent/domain/port/cache.port';
import { ToolNotFoundError } from '@/server/modules/agent/domain/errors';
import type { Tool } from '@/server/modules/agent/domain/model/tool.base';
import type { ToolSet } from '@/server/modules/agent/domain/model/tool-set.vo';
import { LLM_PORT, type LlmPort } from '@/server/shared/llm.port';
import { generateId } from '@/shared/utils';
import { LEGACY_TOOL_NAMES } from '@/shared/constants';
import { TraceContext } from '@/server/utils/trace-context';
import { LoopGuards } from '@/server/modules/agent/domain/model/hook';
import { HOOK_TYPES } from '@/server/modules/agent/application/hooks/registry';
import { RunContextProjector } from './run-context-projector';
import { AgentService } from './agent.service';
import { runReactLoop } from './react-loop';
import { ToolLatencyTracker } from './tool-latency-tracker';
import { BackgroundTaskRegistry } from './background-task-registry';
import { Role, type LlmMessage } from '@/shared/types/entities';
import Logger from '@/server/utils/logger';
import { traceGen } from '@/server/utils/otel';
import { SpanStatusCode } from '@opentelemetry/api';
import chalk from 'chalk';
import {
  CACHE_PORT,
  AUTHORIZATION_PORT,
} from '@/server/modules/agent/agent.di-tokens';
import type { AuthorizationPort } from '@/server/modules/agent/domain/port/authorization.port';
import { Inject } from '@nestjs/common';
import type { EnrichedEvent, RunEvent } from '@/shared/types/events';
import { classifyError } from '@/server/modules/agent/domain/errors/error-code';

/** 落库工件(round/observation/resource/compact):不进 AgentRun 的内存事件流——由作业运行器直接消费并写事件日志。 */
const PERSISTED_EVENT_TYPES = new Set([
  'round',
  'observation',
  'resource',
  'compact',
]);

export class AgentRunExecutor {
  private readonly logger = Logger.child({ source: 'AgentRunExecutor' });
  /** 活跃 run 注册表——cancel(runId) 据此找到内存中的 AgentRun。 */
  private readonly activeRuns = new Map<string, AgentRun>();

  constructor(
    @Inject(LLM_PORT) private readonly llm: LlmPort,
    @Inject(CACHE_PORT) private readonly cache: CachePort,
    @Inject(AUTHORIZATION_PORT) private readonly auth: AuthorizationPort,
    @Inject(AgentService) private readonly agentService: AgentService,
    @Inject(ModuleRef) private readonly moduleRef: ModuleRef,
    @Inject(BackgroundTaskRegistry)
    private readonly backgroundTasks: BackgroundTaskRegistry,
    @Inject(MODEL_REGISTRY_PORT)
    private readonly modelRegistry: ModelRegistryPort,
  ) {}

  async createRun(params: LaunchParams): Promise<{
    run: AgentRun;
    ctx: AgentRunContext;
    runTool: ToolExecutor;
  }> {
    const { runtimeConfig } = params;
    const modelId = runtimeConfig.model?.modelId;

    this.logger.info(
      `Create run ${chalk.cyan(params.runId)} — model: ${chalk.yellowBright(modelId ?? '(default)')}`,
    );

    const config = this.agentService.buildResolvedRunConfig(runtimeConfig);
    // 预算每个 run 算一次：压缩、写入限流、summary 各段的上限都从它取。
    const budget = contextBudget(
      this.modelRegistry.resolveContextSize(runtimeConfig),
      runtimeConfig.context,
    );

    const run = new AgentRun(params.runId, config);

    // 视图末尾的不落库内容，每个 run 开始时定一次：会话环境在前，后台任务未读输出在后。
    // 会话环境由启动方给(子 agent 默认不给)；后台任务输出只属于主 run。
    const feed = params.parentSignal
      ? null
      : this.backgroundTasks.collectConversationFeed(params.conversationId);
    const trailer: LlmMessage[] = [
      ...(params.environment
        ? [{ role: Role.USER, content: params.environment }]
        : []),
      ...(feed ? [{ role: Role.USER, content: feed }] : []),
    ];

    const ctx: AgentRunContext = {
      run,
      config,
      runId: run.runId,
      workDir: params.workDir,
      conversationId: params.conversationId,
      signal: run.signal,
      llm: this.llm,
      cache: this.cache,
      auth: this.auth,
      prefix: params.prefix,
      log: [...params.events],
      trailer: trailer.length > 0 ? trailer : undefined,
      // per-run 瞬态：TRANSIENT providers 经 ModuleRef.resolve 每次 promise 新建
      hooks: new LoopGuards(await this.resolveHooks()),
      projector: await this.moduleRef.resolve(RunContextProjector),
      pipeline: new ToolOutputPipeline(this.cache, budget),
      budget,
      toolSet: params.toolSet,
      projected: [],
    };

    return {
      run,
      ctx,
      runTool: (toolName, args) =>
        this.executeTool(ctx, toolName, args, params.toolSet),
    };
  }

  async *launch(params: LaunchParams): AsyncGenerator<EnrichedEvent> {
    const { run, ctx, runTool } = await this.createRun(params);

    // 父取消传播到子 run：父信号 abort 即 cancel 本 run（仅子 agent 场景需要）。
    if (params.parentSignal) {
      if (params.parentSignal.aborted) run.cancel('parent aborted');
      else
        params.parentSignal.addEventListener('abort', () =>
          run.cancel('parent aborted'),
        );
    }

    this.activeRuns.set(run.runId, run);
    try {
      yield* this.execute(run, ctx, runTool);
    } finally {
      this.activeRuns.delete(run.runId);
    }
  }

  async *execute(
    run: AgentRun,
    ctx: AgentRunContext,
    runTool: ToolExecutor,
  ): AsyncGenerator<EnrichedEvent> {
    if (TraceContext.get()) TraceContext.update({ runId: run.runId });
    const startedAt = Date.now();
    const tracker = new ToolLatencyTracker(this.logger);
    if (!run.isTerminated) yield run.start();

    yield* traceGen(
      'agent.run',
      {
        'run.id': run.runId,
        'conversation.id': ctx.conversationId,
        'model.id': ctx.config.runtimeConfig.model?.modelId ?? 'default',
      },
      span =>
        async function* (this: AgentRunExecutor) {
          try {
            for await (const event of runReactLoop(ctx, runTool)) {
              const enriched = PERSISTED_EVENT_TYPES.has(event.type)
                ? ({ ...event, runId: run.runId, at: Date.now() } as const)
                : run.append(event);
              if (!enriched) continue;
              tracker.observe(enriched);
              yield enriched;
            }

            if (!run.isTerminated) {
              yield run.complete();
            }
          } catch (err) {
            // abort / 已终态：控制流退出不标记 span 异常。
            if (ctx.signal.aborted || run.isTerminated) return;
            span.recordException(err as Error);
            span.setStatus({
              code: SpanStatusCode.ERROR,
              message: (err as Error)?.message ?? String(err),
            });
            this.logger.error(`Run ${chalk.cyan(run.runId)} failed: ${err}`);
            yield run.fail(
              (err as Error)?.message ?? String(err),
              classifyError(err),
            );
          } finally {
            span.setAttribute('run.status', run.currentStatus);
            span.setAttribute('run.iterations', tracker.iterations);
            span.setAttribute('run.duration_ms', Date.now() - startedAt);
            this.logger.info(
              `Run ${chalk.cyan(run.runId)} → ${run.currentStatus}`,
              {
                status: run.currentStatus,
                iterations: tracker.iterations,
                durationMs: Date.now() - startedAt,
                model: ctx.config.runtimeConfig.model?.modelId,
              },
            );
          }
        }.call(this),
    );

    // 外部取消:终态事件由 cancel() 记入 run 日志,不经执行循环下发——在此补发,
    // 保证终态事件是 launch 流的最后一条(作业运行器与子 agent 聚合据此收敛)。
    if (run.currentStatus === 'cancelled') yield run.eventStream.at(-1)!;
  }

  /** 取消本实例持有的 run;不在本实例(或已终态)→ false,取消事件经 launch 流回流。 */
  cancel(runId: string, reason: string): boolean {
    const run = this.activeRuns.get(runId);
    return run ? run.cancel(reason) !== null : false;
  }

  /** 取活跃 run（仅本实例内存）;不存在 → undefined。 */
  getActiveRun(runId: string): AgentRun | undefined {
    return this.activeRuns.get(runId);
  }

  // 子 agent 的提问/审批由父 run 的 call_subagents 转交给用户；请求 id 登记在这里，
  // 答案经作业控制面按 requestId 回到发起的那个子 run。

  private readonly escalations = new Map<string, AgentRun>();

  registerEscalation(requestId: string, run: AgentRun): void {
    this.escalations.set(requestId, run);
  }

  releaseEscalation(requestId: string): void {
    this.escalations.delete(requestId);
  }

  /** HITL 的目标 run：带 requestId 的是子 agent 上报的请求，否则就是作业自己的 run。 */
  resolveInputTarget(runId: string, requestId?: string): AgentRun | undefined {
    return (
      (requestId ? this.escalations.get(requestId) : undefined) ??
      this.activeRuns.get(runId)
    );
  }

  /** per-run 瞬态 hooks：resolve 对 TRANSIENT 每次新建（get 不支持 scoped provider）。 */
  private resolveHooks(): Promise<Hook[]> {
    return Promise.all(HOOK_TYPES.map(T => this.moduleRef.resolve(T)));
  }

  private executeTool(
    ctx: AgentRunContext,
    toolName: string,
    args: Record<string, unknown>,
    toolSet: ToolSet,
  ): AsyncGenerator<RunEvent, ToolRunResult, void> {
    const name = LEGACY_TOOL_NAMES[toolName] ?? toolName;
    if (!toolSet.has(name)) throw new ToolNotFoundError(name);
    let tool: Tool;
    try {
      tool = this.moduleRef.get<Tool>(name, { strict: false });
    } catch {
      throw new ToolNotFoundError(toolName);
    }

    const toolCall = new ToolCall(generateId('tc'), tool, args, ctx);

    return toolCall.execute();
  }
}
