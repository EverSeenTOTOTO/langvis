import { Inject } from '@nestjs/common';
import { tool } from '@/server/modules/agent/application/tools/register-tool';
import type { Logger } from '@/server/utils/logger';
import rootLogger from '@/server/utils/logger';
import { ToolIds } from '@/shared/constants';

const logger = rootLogger.child({ source: 'CallSubagentsTool' });
import type { ToolConfig } from '@/shared/types';
import { Tool } from '@/server/modules/agent/domain/model/tool.base';
import type { ToolCallContext } from '@/server/modules/agent/domain/port/tool-call-context.port';
import type { EnrichedEvent, RunEvent } from '@/shared/types/events';
import { generateId } from '@/shared/utils';
import { mergeGenerators } from '@/server/utils/mergeGenerators';
import { AgentRunExecutor } from '@/server/modules/agent/application/service/agent-run-executor';
import type { LaunchParams } from '@/server/modules/agent/domain/port/agent-run-context.port';
import { AgentService } from '@/server/modules/agent/application/service/agent.service';
import { SUBAGENT_PROMPT } from '@/server/modules/agent/application/service/base-prompt';
import type {
  CallSubagentsInput,
  CallSubagentsOutput,
  ChildRunResult,
} from './config';

// CallSubagents —— 主 agent 并发派生对话无关的子 run（经 Launcher），全部结束后 allSettled 收集终态。
// 子 ToolSet = 默认全集 ∖ {call_subagents, ask_user}：禁嵌套、禁 HITL。
@tool(ToolIds.CALL_SUBAGENTS)
export default class CallSubagentsTool extends Tool<CallSubagentsOutput> {
  readonly id!: string;
  readonly config!: ToolConfig;
  protected readonly logger!: Logger;

  constructor(
    @Inject(AgentRunExecutor) private readonly executor: AgentRunExecutor,
    @Inject(AgentService) private readonly agentService: AgentService,
  ) {
    super();
  }

  async *call(
    ctx: ToolCallContext,
  ): AsyncGenerator<RunEvent, CallSubagentsOutput, void> {
    ctx.signal.throwIfAborted();

    const { children } = ctx.input as unknown as CallSubagentsInput;
    logger.info(`subagents fan-out: ${children.length} child run(s)`);

    // 子 agent 与父同预设、同授权，只是不能嵌套派生；它向人的提问与审批经父 run 越级上报。
    const exclude = [ToolIds.CALL_SUBAGENTS];
    const childToolSet = this.agentService.buildToolSet(
      ctx.runtimeConfig,
      exclude,
    );
    const childPrefix = await this.agentService.prefix(ctx.runtimeConfig, {
      exclude,
      base: SUBAGENT_PROMPT,
    });

    const plans = children.map(spec => ({ spec, runId: generateId('run') }));
    const briefOf = new Map(plans.map(p => [p.runId, p.spec.brief]));

    const launches = plans.map(({ spec, runId }) => {
      const params: LaunchParams = {
        runId,
        workDir: ctx.workDir,
        conversationId: ctx.conversationId,
        runtimeConfig: ctx.runtimeConfig,
        prefix: [
          ...childPrefix,
          { role: 'system', content: `## 任务背景\n${spec.brief}` },
          { role: 'user', content: spec.query },
        ],
        events: [],
        toolSet: childToolSet,
        parentSignal: ctx.signal,
        usagePool: ctx.usagePool,
        parentRunId: ctx.run.runId,
      };
      return this.executor.launch(params);
    });

    // 每子一次性通报 { childRunId, brief, query }：带 childRunId，projectRun 既有
    // 规则即保留，前端无需读父 toolArgs、无需 runId↔index 映射。
    for (const { spec, runId } of plans) {
      yield {
        type: 'tool_progress',
        callId: ctx.callId,
        data: { childRunId: runId, brief: spec.brief, query: spec.query },
      };
    }

    // 收集每个 child 的终态（按 runId）。
    const results = new Map<string, ChildRunResult>();
    const ensure = (runId: string): ChildRunResult => {
      let r = results.get(runId);
      if (!r) {
        r = { runId, status: 'running' };
        results.set(runId, r);
      }
      return r;
    };

    // 并发汇流：任一 child 有事件就向父 run 汇报（tool_progress，projectRun 不计入步骤）。
    const escalations: string[] = [];
    try {
      for await (const event of mergeGenerators(launches)) {
        // 越级上报：子的待答请求顶层转出（requestId = 父调用#子run），答案经控制面按 requestId 回到子 run。
        const awaiting = isAwaitingInput(event);
        const run = awaiting
          ? this.executor.getActiveRun(event.runId)
          : undefined;
        if (awaiting && run) {
          const requestId = `${ctx.callId}#${event.runId}`;
          const brief = briefOf.get(event.runId) ?? '';
          this.executor.registerEscalation(requestId, run);
          escalations.push(requestId);
          yield {
            type: 'tool_progress',
            callId: requestId,
            data: {
              ...awaiting,
              message: `${awaiting.message}\n\n（来自子任务「${brief}」）`,
              source: { childRunId: event.runId, brief },
            },
          };
          continue;
        }

        yield {
          type: 'tool_progress',
          callId: ctx.callId,
          data: { childRunId: event.runId, event },
        };

        if (
          event.type === 'tool_call' &&
          event.toolName === ToolIds.RESPONSE_USER
        ) {
          ensure(event.runId).response = String(
            (event.toolArgs as { message?: unknown }).message ?? '',
          );
        } else if (event.type === 'final') {
          ensure(event.runId).status = 'completed';
        } else if (event.type === 'error') {
          ensure(event.runId).status = 'failed';
        } else if (event.type === 'cancelled') {
          ensure(event.runId).status = 'cancelled';
        }
      }
    } finally {
      for (const requestId of escalations) {
        this.executor.releaseEscalation(requestId);
      }
    }

    const byStatus = [...results.values()].reduce(
      (acc, r) => {
        acc[r.status] = (acc[r.status] ?? 0) + 1;
        return acc;
      },
      {} as Record<string, number>,
    );
    logger.info(`subagents done: ${results.size} child run(s)`, byStatus);

    return { results: [...results.values()] };
  }
}

/** 子 run 的待答请求（AskUser 的 awaiting_input 进度事件）及其给用户看的文案与表单。 */
function isAwaitingInput(
  event: EnrichedEvent,
): { status: 'awaiting_input'; message: string; schema: unknown } | undefined {
  if (event.type !== 'tool_progress') return undefined;
  const data = event.data as {
    status?: unknown;
    message?: unknown;
    schema?: unknown;
  };
  if (data?.status !== 'awaiting_input' || typeof data.message !== 'string') {
    return undefined;
  }
  return {
    status: 'awaiting_input',
    message: data.message,
    schema: data.schema,
  };
}
