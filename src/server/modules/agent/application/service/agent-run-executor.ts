import { ModuleRef } from '@nestjs/core';
import { EventBus } from '@nestjs/cqrs';
import { AgentRun } from '@/server/modules/agent/domain/model/agent-run.entity';
import { ToolCall } from '@/server/modules/agent/domain/model/tool-call.entity';
import type { Hook } from '@/server/modules/agent/domain/model/hook';
import type {
  AgentRunContext,
  ToolExecutor,
  ToolRunResult,
} from '@/server/modules/agent/domain/port/agent-run-context.port';
import type { CachePort } from '@/server/modules/agent/domain/port/cache.port';
import { ToolNotFoundError } from '@/server/modules/agent/domain/errors';
import type { Tool } from '@/server/modules/agent/domain/model/tool.base';
import type { ToolSet } from '@/server/modules/agent/domain/model/tool-set.vo';
import type { LlmPort } from '@/server/shared/llm.port';
import { LLM_PORT } from '@/server/infrastructure/llm/llm.tokens';
import { generateId } from '@/shared/utils';
import { TraceContext } from '@/server/utils/trace-context';
import type { LlmMessage } from '@/shared/types/entities';
import type { ConversationConfig } from '@/server/modules/conversation/contracts';
import { HookPlan } from '@/server/modules/agent/domain/model/hook';
import { HOOK_TYPES } from '@/server/modules/agent/application/hooks/registry';
import { RunContextProjector } from './run-context-projector';
import { AgentService } from './agent.service';
import { runReactLoop } from './react-loop';
import { ToolLatencyTracker } from './tool-latency-tracker';
import { BackgroundTaskRegistry } from './background-task-registry';
import { Role } from '@/shared/types/entities';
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
import {
  RunLifecycleEnded,
  RunLifecycleStarted,
} from '@/server/modules/agent/contracts';

/** 消息投影事件：不入 eventStream（全文与 text_chunk 重复持久化），富化后仅经 CQRS 送会话侧投影器。 */
const PROJECTOR_EVENT_TYPES = new Set(['round', 'observation', 'snapshot']);

/** 对话无关的 run 启动参数——conv 与子 agent 都用它驱动 Launcher。 */
export interface LaunchParams {
  runId: string;
  workDir: string;
  /** 会话句柄：授权 grant 按 conversationId 持久（workDir 文件），跨 run 复用。 */
  conversationId: string;
  /** conv 侧一次性 parse 的运行时配置（agent 直接复用，不再二次 parse）。contextSize 按需派生，不在此处。 */
  runtimeConfig: ConversationConfig;
  /** run 初始消息——assembleSeed 产物(system+today+会话投影,assistant 已是信封原文 raw)。 */
  seed: LlmMessage[];
  /** 种子前缀边界:[0,seedBase) 逐字不折叠;由 assembleSeed 决定。 */
  seedBase: number;
  /** 该 run 的有界工具集——executeTool 仅允许集合内成员。conv 传全集，子 agent 传 parent.without(...) 子集。 */
  toolSet: ToolSet;
  /** 是否允许 HITL。conv run = true；子 agent = false。 */
  interactive: boolean;
  /** 父 run 的取消信号（子 agent 用）；父 abort 时传播并 cancel 本 run。 */
  parentSignal?: AbortSignal;
  /** 父 runId（子 agent 用）——事件日志里子 run 生命周期行的 parentRunId。 */
  parentRunId?: string;
}

export class AgentRunExecutor {
  private readonly logger = Logger.child({ source: 'AgentRunExecutor' });
  /** 活跃 run 注册表——cancel(runId) 据此找到内存中的 AgentRun。 */
  private readonly activeRuns = new Map<string, AgentRun>();

  constructor(
    @Inject(EventBus) private readonly eventBus: EventBus,
    @Inject(LLM_PORT) private readonly llm: LlmPort,
    @Inject(CACHE_PORT) private readonly cache: CachePort,
    @Inject(AUTHORIZATION_PORT) private readonly auth: AuthorizationPort,
    @Inject(AgentService) private readonly agentService: AgentService,
    @Inject(ModuleRef) private readonly moduleRef: ModuleRef,
    @Inject(BackgroundTaskRegistry)
    private readonly backgroundTasks: BackgroundTaskRegistry,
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

    const run = new AgentRun(params.runId, config);

    const messages = [...params.seed];
    // 后台任务未读输出注入（每个主 run 开始一次性；子 agent 不感知会话后台任务）
    if (!params.parentSignal) {
      const feed = this.backgroundTasks.collectConversationFeed(
        params.conversationId,
      );
      if (feed) messages.push({ role: Role.USER, content: feed });
    }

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
      messages,
      base: params.seedBase,
      // per-run 瞬态：TRANSIENT providers 经 ModuleRef.resolve 每次 promise 新建
      hooks: new HookPlan(await this.resolveHooks()),
      projector: await this.moduleRef.resolve(RunContextProjector),
      toolSet: params.toolSet,
      interactive: params.interactive,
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
    // 全 run(含子 agent)生命周期开——conv 落事件日志(部分唯一索引幂等)。
    this.eventBus.publish(
      new RunLifecycleStarted(params.conversationId, {
        conversationId: params.conversationId,
        runId: run.runId,
        ...(params.parentRunId && { parentRunId: params.parentRunId }),
      }),
    );

    try {
      yield* this.execute(run, ctx, runTool);
    } finally {
      this.activeRuns.delete(run.runId);
      this.publishLifecycleEnded(params, run);
    }
  }

  /** 生命周期终:finally 发布——父 abort/异常路径必有终态(进程崩溃由 boot sweep 兜底)。 */
  private publishLifecycleEnded(params: LaunchParams, run: AgentRun): void {
    const terminal = [...run.eventStream]
      .reverse()
      .find(e => e.type === 'error' || e.type === 'cancelled');
    const reason =
      terminal?.type === 'error'
        ? terminal.error
        : terminal?.type === 'cancelled'
          ? terminal.reason
          : undefined;
    this.eventBus.publish(
      new RunLifecycleEnded(params.conversationId, {
        conversationId: params.conversationId,
        runId: run.runId,
        ...(params.parentRunId && { parentRunId: params.parentRunId }),
        status:
          run.currentStatus === 'completed' || run.currentStatus === 'cancelled'
            ? run.currentStatus
            : 'failed',
        ...(reason && { reason }),
      }),
    );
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
              const enriched = PROJECTOR_EVENT_TYPES.has(event.type)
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
  }

  cancel(runId: string, reason: string): EnrichedEvent | null {
    const run = this.activeRuns.get(runId);
    return run?.cancel(reason) ?? null;
  }

  /** 取活跃 run（内存中）——CRUD 实时进度读取用；不存在则 undefined（调用方回落到 repo）。 */
  getActiveRun(runId: string): AgentRun | undefined {
    return this.activeRuns.get(runId);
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
    if (!toolSet.has(toolName)) throw new ToolNotFoundError(toolName);
    let tool: Tool;
    try {
      tool = this.moduleRef.get<Tool>(toolName, { strict: false });
    } catch {
      throw new ToolNotFoundError(toolName);
    }

    const toolCall = new ToolCall(generateId('tc'), tool, args, ctx);

    return toolCall.execute();
  }
}
