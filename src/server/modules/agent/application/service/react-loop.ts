import { ToolIds } from '@/shared/constants';
import type { RunEvent } from '@/shared/types/events';
import {
  EMPTY_RESPONSE_NUDGE,
  PARSE_ERROR_OBSERVATION_PREFIX,
  parseResponse,
  ReActStreamSplitter,
} from '@/server/modules/agent/domain/model/react-message';
import type {
  AgentRunContext,
  ParsedAction,
  ToolExecutor,
  ToolRunResult,
} from '@/server/modules/agent/domain/port/agent-run-context.port';
import type { LogRow } from '@/server/modules/agent/domain/model/run-log';
import {
  appendRow,
  resultRow,
} from '@/server/modules/agent/domain/model/run-log';
import {
  ContinueTick,
  StopLoop,
} from '@/server/modules/agent/domain/model/hook';
import { mergeGenerators } from '@/server/utils/mergeGenerators';
import Logger from '@/server/utils/logger';
import { recordErr, stripStack } from '@/server/utils/record-err';

const logger = Logger.child({ source: 'ReactLoop' });

// 主循环只有两个接缝：视图（ctx.projector.project，每个 tick 调模型前）与守卫（ctx.hooks.review，解析出动作后、执行前）。
// 行簿记统一走 commit：往日志镜像追加一行并产出它的落库工件——镜像与事件日志始终同构。

function* commit(
  ctx: AgentRunContext,
  row: LogRow,
): Generator<RunEvent, void, void> {
  yield appendRow(ctx.log, row, ctx.runId);
}

// ── 多动作批调度：parallel 段内并发、serial 是栅栏（排干在飞行批后独自执行）──

/** 并发段策略（汇流内核见 utils/mergeGenerators）：事件实时交织，返回值按入参序收集；任一失败整段抛错。 */
async function* runConcurrent(
  generators: AsyncGenerator<RunEvent, ToolRunResult, void>[],
): AsyncGenerator<RunEvent, ToolRunResult[], void> {
  const outcomes = yield* mergeGenerators(generators);
  const results: ToolRunResult[] = [];
  for (const o of outcomes) {
    if (!o || !o.ok) throw o?.error;
    results.push(o.value);
  }
  return results;
}

// 按发射序过批：连续 parallel 工具并发执行；serial 工具等前序全部完成后独自执行。 返回各动作结果（发射序），Observation 由调用方按序回灌。
async function* executeBatch(
  ctx: AgentRunContext,
  actions: readonly ParsedAction[],
  runTool: ToolExecutor,
): AsyncGenerator<RunEvent, ToolRunResult[], void> {
  const isRead = (name: string) => ctx.toolSet?.isRead(name) ?? false;
  const results: ToolRunResult[] = [];
  let i = 0;
  while (i < actions.length) {
    ctx.signal.throwIfAborted();
    if (isRead(actions[i]!.tool)) {
      let j = i;
      while (j < actions.length && isRead(actions[j]!.tool)) j++;
      const segment = yield* runConcurrent(
        actions.slice(i, j).map(a => runTool(a.tool, a.input)),
      );
      results.push(...segment);
      i = j;
    } else {
      results.push(yield* runTool(actions[i]!.tool, actions[i]!.input));
      i++;
    }
  }
  return results;
}

export async function* runReactLoop(
  ctx: AgentRunContext,
  runTool: ToolExecutor,
): AsyncGenerator<RunEvent, void, void> {
  const model = ctx.config.runtimeConfig.model ?? {};
  let emptyResponses = 0;
  const telemetry = ctx.telemetry;

  for (;;) {
    ctx.signal.throwIfAborted();
    // 遥测接缝：段边界的标记与知情时刻的事实——只报数，不改控制流（第三个接缝，见可观测性技术方案）。
    telemetry.mark('stepStart');
    try {
      // 视图接缝：日志镜像 → 本 tick LLM 视图（超阈值时投影器已先压缩）；遥测随视图直发。
      const view = await ctx.projector.project(ctx);
      telemetry.meta({ viewTokens: view.tokens, viewWindowTokens: view.total });
      telemetry.mark('projected');
      ctx.projected = view.messages;
      yield* view.events;
      if (view.overflow) {
        yield* commit(ctx, {
          type: 'assistant_output',
          payload: { content: view.overflow.text },
        });
        telemetry.meta({ guardDecision: 'stop' });
        telemetry.mark('reviewed');
        throw new StopLoop();
      }

      // 流式消费：正文 delta 边流边发（thought / response_user 的 text_chunk），
      // 原生思维链分片直发 thought 事件（不进 content，信封解析不受污染）。
      const splitter = new ReActStreamSplitter();
      let content = '';
      telemetry.mark('chatStart');
      // 手动推进以拿到流的完成值(上游 responseId)——for-await 拿不到 return 值。
      const stream = ctx.llm.chat(
        model.modelId,
        {
          messages: ctx.projected,
          temperature: model.temperature,
          stop: ['Observation:', 'Observation：'],
        },
        ctx.signal,
      );
      let responseId: string | undefined;
      for (;;) {
        const next = await stream.next();
        if (next.done) {
          responseId = next.value.responseId;
          break;
        }
        const chunk = next.value;
        if (typeof chunk === 'string') {
          content += chunk;
          for (const ev of splitter.push(chunk)) yield ev;
        } else if ('reasoning' in chunk) {
          yield { type: 'thought', content: chunk.reasoning };
        } else {
          // 上游透明重试：只是信号，不计入本轮正文
          yield { type: 'upstream_retry', ...chunk.upstreamRetry };
        }
      }
      for (const ev of splitter.flush()) yield ev;
      telemetry.mark('chatDone');
      if (!content) {
        // 空响应 nudge：回灌一条提示驱动模型立即行动；连续 2 次仍空才判定模型故障
        if (++emptyResponses > 2) {
          telemetry.meta({ emptyResponse: true, rawText: '' });
          telemetry.mark('parseFailed');
          throw new Error('No response from model');
        }
        telemetry.meta({ emptyResponse: true });
        yield* commit(ctx, {
          type: 'tool_result',
          payload: { observation: EMPTY_RESPONSE_NUDGE },
        });
        telemetry.mark('committed');
        continue;
      }
      emptyResponses = 0;
      logger.debug(`ReAct origin response: ${content}`);
      yield* commit(ctx, {
        type: 'assistant_output',
        payload: { content, ...(responseId && { responseId }) },
      });
      telemetry.mark('committed');

      // 解析成功挂到 ctx.pendingActions 供守卫直读。
      let actions: ParsedAction[];
      try {
        actions = parseResponse(content);
      } catch (error) {
        const parseError = (error as Error)?.message ?? String(error);
        // 解析失败是模型的锅、可恢复：warn，去掉我们自己解析器的栈；原文留在步记录里，这里只记原因与长度。
        recordErr(
          'parse',
          stripStack(error),
          { rawTextChars: content.length },
          { level: 'warn' },
        );
        const observation = PARSE_ERROR_OBSERVATION_PREFIX + parseError;
        telemetry.meta({ parseFailed: true, parseError, rawText: content });
        yield* commit(ctx, { type: 'tool_result', payload: { observation } });
        telemetry.mark('parseFailed');
        continue;
      }
      telemetry.mark('parsed');
      ctx.pendingActions = actions;

      // 守卫接缝：动作已解析、尚未执行——唯一可以拦截的地方。
      if (ctx.hooks) yield* ctx.hooks.review(ctx);
      telemetry.meta({ guardDecision: 'pass' });
      telemetry.mark('reviewed');

      if (actions.length === 1) {
        const { tool, input } = actions[0]!;
        const result = yield* runTool(tool, input);
        // response_user 成功（completed=delivered）才退出；失败不退出，回灌 error 供模型重试。
        if (tool === ToolIds.RESPONSE_USER && result.status === 'completed') {
          telemetry.mark('toolsDone');
          return;
        }

        yield* commit(ctx, resultRow(ctx.log, tool, result));
      } else {
        // 多动作批：parallel 段并发、serial 栅栏；Observation 按发射序回灌（配对不变式）。
        // response_user 等控制流工具已在 parse 层禁止出现在多块响应中。
        const results = yield* executeBatch(ctx, actions, runTool);
        for (const [i, result] of results.entries()) {
          yield* commit(ctx, resultRow(ctx.log, actions[i]!.tool, result));
        }
      }
      telemetry.mark('toolsDone');
    } catch (e) {
      // 守卫经 sentinel 表态：ContinueTick→下一轮，StopLoop→退出；其余上抛。
      if (e instanceof ContinueTick) {
        telemetry.meta({
          guardDecision: 'continue',
          guardGate: e.gate ?? null,
        });
        telemetry.mark('reviewed');
        continue;
      }
      if (e instanceof StopLoop) {
        telemetry.meta({ guardDecision: 'stop', guardGate: e.gate ?? null });
        telemetry.mark('reviewed');
        return;
      }
      throw e;
    }
  }
}
