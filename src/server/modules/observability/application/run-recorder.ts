import { Inject, Injectable, type OnModuleDestroy } from '@nestjs/common';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import Logger from '@/server/utils/logger';
import { generateId } from '@/shared/utils';
import { signals } from '@/server/shared/signal';
import { TraceContext } from '@/server/utils/trace-context';
import { SERVICE_VERSION } from '@/server/utils/version';
import {
  noopTelemetry,
  type RunTelemetry,
  type StepMeta,
  type TelemetryMark,
} from '@/server/shared/run-telemetry';
import {
  loadObservabilityFlag,
  setObservabilityFlagLoader,
} from '@/server/shared/observability-flag';
import { SETTINGS_REPOSITORY } from '@/server/modules/settings/settings.di-tokens';
import type { SettingsRepositoryPort } from '@/server/modules/settings/domain/port/settings.repository.port';
import { INFRA_ERROR_CODES, type EnrichedEvent } from '@/shared/types/events';
import { ToolIds } from '@/shared/constants';
import type {
  GuardGate,
  RunCompaction,
  RunModelCall,
  RunRecord,
  RunStep,
  RunToolCall,
  SlowQuery,
  ToolFailureCategory,
  UsageSource,
  UsageTotals,
  WorkdirType,
} from '@/shared/types/observability';
import { CONVERSATION_REPOSITORY } from '@/server/modules/conversation/conversation.di-tokens';
import type { ConversationRepositoryPort } from '@/server/modules/conversation/domain/port/conversation.repository.port';
import { RUN_RECORD_REPOSITORY } from '../observability.di-tokens';
import { observabilityPolicy } from '@/server/shared/observability-policy';
import type {
  ObservabilityPort,
  RunOutcome,
  RunStartInfo,
} from '../domain/port/observability.port';
import type { RunRecordRepositoryPort } from '../domain/port/run-record.repository.port';

type IoKind = 'persist' | 'push';
/** 进程内单调计数：标记与 io 都记它——同一毫秒里的先后靠它分，时间戳只用来算时长。 */
let clock = 0;
interface Mark {
  at: number;
  seq: number;
}
interface IoEntry {
  seq: number;
  kind: IoKind;
  ms: number;
}
interface OpenToolCall {
  name: string;
  args: Record<string, any>;
  startedAt: number;
  answeredBy: string | null;
}
interface StepState {
  seq: number;
  start: Mark;
  marks: Partial<Record<TelemetryMark, Mark>>;
  meta: StepMeta;
  io: IoEntry[];
  slowQueries: SlowQuery[];
  chatTtftMs: number | null;
  stepsSinceCompaction: number;
}
interface RunState {
  info: RunStartInfo;
  record: RunRecord;
  step: StepState | null;
  sinceCompaction: number;
  compactions: number;
  openToolCalls: Map<string, OpenToolCall>;
  pendingToolCalls: RunToolCall[];
  pendingCompactions: RunCompaction[];
  pendingCompaction: Partial<RunCompaction> | null;
  /** 代答的闸（守卫 StopLoop 带的 gate）；溢出收尾没有闸但也是系统替模型收尾。 */
  guardGate: GuardGate | null;
  stoppedBySystem: boolean;
  firstChunkAt: Date | null;
  outcome: RunOutcome | null;
  chain: Promise<void>;
}

/** 目录类型按路径约定判一次（基线决策 8）：归档目录 / 系统临时目录 / 含 .git 的代码仓 / 其他。 */
function classifyWorkdir(path: string | null | undefined): WorkdirType {
  if (!path) return 'other';
  if (/[\\/]email-archive(\/|$)/.test(path)) return 'archive';
  if (/[\\/]ws_[0-9a-f]+$/.test(path)) return 'temp';
  try {
    if (existsSync(join(path, '.git'))) return 'repo';
  } catch {
    // 目录不可达按其他
  }
  return 'other';
}

/** 运行记录器：每运行一个缓冲、一条串行写链，全部在业务事务之外；写失败只计数，不抛进业务。 */
/** 「终态即完整」靠执行器在生成器 finally 里 await finalize，运行器才会走到作业终态。 */
@Injectable()
export class RunRecorder implements ObservabilityPort, OnModuleDestroy {
  private readonly logger = Logger.child({ source: 'RunRecorder' });
  private readonly runs = new Map<string, RunState>();
  private readonly unsubscribes: Array<() => void> = [];
  recordsLost = 0;
  lastFlushMs: number | null = null;

  constructor(
    @Inject(RUN_RECORD_REPOSITORY)
    private readonly repo: RunRecordRepositoryPort,
    @Inject(CONVERSATION_REPOSITORY)
    private readonly convRepo: ConversationRepositoryPort,
    @Inject(SETTINGS_REPOSITORY)
    private readonly settingsRepo: SettingsRepositoryPort,
  ) {
    // 全局开关在用户设置里：这里装上读取方式，同步读的信号处理器共用这一份缓存。
    setObservabilityFlagLoader(
      async userId =>
        (await this.settingsRepo.findByUserId(userId).catch(() => null))
          ?.observabilityEnabled ?? true,
    );
    this.unsubscribes.push(
      signals.on('hitl.submitted', ({ runId, userId }) => {
        const state = this.runs.get(runId);
        if (!state || !userId) return;
        for (const open of state.openToolCalls.values()) {
          if (open.name === ToolIds.ASK_USER) open.answeredBy = userId;
        }
      }),
      signals.on('db.slowQuery', ({ ms, sql }) => {
        const runId = TraceContext.get()?.runId;
        const state = runId ? this.runs.get(runId) : undefined;
        if (!state?.step) return;
        if (
          state.step.slowQueries.length < observabilityPolicy.slowQueriesPerStep
        ) {
          state.step.slowQueries.push({ ms, sql });
        }
      }),
    );
  }

  onModuleDestroy(): void {
    for (const off of this.unsubscribes) off();
  }

  async runStarted(info: RunStartInfo): Promise<RunTelemetry> {
    const conversation = await this.convRepo
      .findById(info.conversationId)
      .catch(() => null);
    const parent = info.parentRunId
      ? this.runs.get(info.parentRunId)
      : undefined;
    const userId = conversation?.userId ?? TraceContext.get()?.userId ?? '';
    // 开关关着：不建状态、不落行，循环拿到的是 no-op（在途运行不受影响，它们开始时就绑定了句柄）。
    if (!(await loadObservabilityFlag(userId))) return noopTelemetry;
    const now = new Date();
    const state: RunState = {
      info,
      record: {
        id: info.runId,
        conversationId: info.conversationId,
        rootJobId: info.parentRunId
          ? (parent?.record.rootJobId ?? info.parentRunId)
          : info.runId,
        jobId: info.parentRunId ? null : info.runId,
        parentRunId: info.parentRunId,
        traceId: info.traceId,
        userId,
        source: conversation?.source ?? 'cli',
        preset: info.preset,
        workdirType: classifyWorkdir(
          conversation?.workspacePath ?? info.workDir,
        ),
        modelId: info.modelId,
        serviceVersion: SERVICE_VERSION,
        params: info.params,
        budget: info.budget,
        status: 'running',
        endErrorCode: null,
        cancelSource: null,
        guardGate: null,
        submittedAt: info.submittedAt,
        startedAt: now,
        firstChunkAt: null,
        endedAt: null,
        queueWaitMs: info.submittedAt
          ? Math.max(0, now.getTime() - info.submittedAt.getTime())
          : null,
        loadMs: info.loadMs ?? null,
        durationMs: null,
        steps: 0,
        toolCalls: 0,
        parseFailures: 0,
        emptyResponses: 0,
        promptTokens: 0,
        completionTokens: 0,
        cachedTokens: null,
        estPromptTokens: 0,
        estCompletionTokens: 0,
        usageSource: 'none',
        incomplete: false,
        createdAt: now,
        updatedAt: now,
      },
      step: null,
      sinceCompaction: 0,
      compactions: 0,
      openToolCalls: new Map(),
      pendingToolCalls: [],
      pendingCompactions: [],
      pendingCompaction: null,
      guardGate: null,
      stoppedBySystem: false,
      firstChunkAt: null,
      outcome: null,
      chain: Promise.resolve(),
    };
    this.runs.set(info.runId, state);
    this.enqueue(state, () => this.repo.insertRun({ ...state.record }));
    return this.telemetryFor(state);
  }

  async finalize(runId: string, outcome: RunOutcome): Promise<void> {
    const state = this.runs.get(runId);
    if (!state) return;
    const now = Date.now();
    this.closeStep(state, now);
    const final = state.outcome ?? outcome;
    const status =
      final.status === 'completed' && state.stoppedBySystem
        ? 'guard_answered'
        : final.status;
    const record = state.record;
    Object.assign(record, {
      status,
      endErrorCode: final.endErrorCode,
      cancelSource: final.cancelSource,
      guardGate: state.guardGate,
      firstChunkAt: state.firstChunkAt,
      endedAt: new Date(now),
      durationMs: now - record.startedAt.getTime(),
      steps: record.steps,
      updatedAt: new Date(now),
    });
    // 传副本：TypeORM 的 insert/update 会回写默认值到传入对象，活记录不能交给它。
    this.enqueue(state, () =>
      this.repo.updateRunIfRunning(runId, { ...record }),
    );
    await this.flush(state);
    this.runs.delete(runId);
  }

  async closeInterrupted(
    runId: string,
    errorCode: string | null,
  ): Promise<void> {
    const state = this.runs.get(runId);
    const now = new Date();
    if (state) {
      this.closeStep(state, now.getTime());
      Object.assign(state.record, {
        status: 'interrupted',
        endErrorCode: errorCode,
        cancelSource: 'watchdog',
        endedAt: now,
        incomplete: true,
        updatedAt: now,
      });
      this.enqueue(state, () =>
        this.repo.updateRunIfRunning(runId, { ...state.record }),
      );
      await this.flush(state);
      this.runs.delete(runId);
      return;
    }
    // 进程死亡后由别的实例收回：这里只剩库里的 running 行。
    await this.repo
      .updateRunIfRunning(runId, {
        status: 'interrupted',
        endErrorCode: errorCode,
        cancelSource: 'watchdog',
        endedAt: now,
        incomplete: true,
        updatedAt: now,
      })
      .catch(err => this.onLoss(runId, err));
  }

  async deleteByRootJob(rootJobId: string): Promise<void> {
    for (const [runId, state] of this.runs) {
      if (state.record.rootJobId === rootJobId) this.runs.delete(runId);
    }
    await this.repo
      .deleteByRootJob(rootJobId)
      .catch(err => this.onLoss(rootJobId, err));
  }

  /** 最近一个作业运行（含它的子运行）的用量：终态后的 conversation_usage 帧带给终端。 */
  async runUsageFor(conversationId: string): Promise<UsageTotals | null> {
    return this.repo.latestJobRunUsage(conversationId).catch(() => null);
  }

  /** 模型调用的归属：当前步与当前在途的工具调用（工具内发起的调用挂在它上面）。 */
  attributionFor(runId: string): {
    stepSeq: number | null;
    toolCallId: string | null;
  } {
    const state = this.runs.get(runId);
    if (!state) return { stepSeq: null, toolCallId: null };
    const open = [...state.openToolCalls.keys()];
    return {
      stepSeq: state.step?.seq ?? null,
      toolCallId: open.at(-1) ?? null,
    };
  }

  /** 模型调用行随运行的写链落库（运行行先于它），运行之外的调用由调用方直接写。 */
  recordModelCall(runId: string, row: RunModelCall): void {
    const state = this.runs.get(runId);
    if (!state) return;
    this.enqueue(state, () => this.repo.insertModelCalls([row]));
  }

  /** UsageRecorder 写模型调用行时同步累计运行用量（同一个缓冲，随步刷新）。 */
  applyModelCall(
    runId: string,
    usage: {
      promptTokens: number | null;
      completionTokens: number | null;
      cachedTokens: number | null;
      estPromptTokens: number | null;
      estCompletionTokens: number | null;
      source: UsageSource;
    },
    stepTtftMs: number | null,
    compaction?: { id: string; durationMs: number },
  ): void {
    const state = this.runs.get(runId);
    if (!state) return;
    const r = state.record;
    r.promptTokens += usage.promptTokens ?? 0;
    r.completionTokens += usage.completionTokens ?? 0;
    if (usage.cachedTokens !== null) {
      r.cachedTokens = (r.cachedTokens ?? 0) + usage.cachedTokens;
    }
    r.estPromptTokens += usage.estPromptTokens ?? 0;
    r.estCompletionTokens += usage.estCompletionTokens ?? 0;
    const sources = new Set<UsageSource>([r.usageSource, usage.source]);
    sources.delete('none');
    r.usageSource =
      sources.has('provider') && sources.has('estimate')
        ? 'mixed'
        : ([...sources][0] ?? 'none');
    if (stepTtftMs !== null && state.step) state.step.chatTtftMs = stepTtftMs;
    if (compaction)
      state.pendingCompaction = {
        modelCallId: compaction.id,
        durationMs: compaction.durationMs,
      };
  }

  io(runId: string, kind: IoKind, ms: number): void {
    this.runs.get(runId)?.step?.io.push({ seq: ++clock, kind, ms });
  }

  private telemetryFor(state: RunState): RunTelemetry {
    return {
      mark: point => this.onMark(state, point),
      meta: info => this.onMeta(state, info),
      observe: event => this.onEvent(state, event),
      io: (kind, ms) => this.io(state.info.runId, kind, ms),
      slowQuery: () => undefined, // 慢查询经 signals db.slowQuery 到达（TypeORM 日志器没有运行上下文）
    };
  }

  private onMark(state: RunState, point: TelemetryMark): void {
    const now = Date.now();
    if (point === 'stepStart') {
      this.closeStep(state, now);
      state.sinceCompaction += 1;
      state.record.steps += 1;
      state.step = {
        seq: state.record.steps,
        start: { at: now, seq: ++clock },
        marks: {},
        meta: {},
        io: [],
        slowQueries: [],
        chatTtftMs: null,
        stepsSinceCompaction:
          state.compactions === 0
            ? state.record.steps - 1
            : state.sinceCompaction,
      };
      return;
    }
    if (!state.step) return;
    state.step.marks[point] = { at: now, seq: ++clock };
  }

  private onMeta(state: RunState, info: StepMeta): void {
    if (!state.step) return;
    Object.assign(state.step.meta, info);
    if (info.guardDecision === 'stop') {
      state.stoppedBySystem = true;
      state.guardGate = info.guardGate ?? null;
    }
    if (info.emptyResponse) state.record.emptyResponses += 1;
    if (info.parseFailed) state.record.parseFailures += 1;
  }

  private onEvent(state: RunState, event: EnrichedEvent): void {
    const at = typeof event.at === 'number' ? event.at : Date.now();
    switch (event.type) {
      case 'tool_call':
        state.openToolCalls.set(event.callId, {
          name: event.toolName,
          args: event.toolArgs,
          startedAt: at,
          answeredBy: null,
        });
        return;
      case 'tool_result':
      case 'tool_error': {
        const open = state.openToolCalls.get(event.callId);
        const failed = event.type === 'tool_error';
        state.record.toolCalls += 1;
        state.pendingToolCalls.push({
          id: event.callId,
          runId: state.info.runId,
          stepSeq: state.step?.seq ?? 0,
          name: event.toolName,
          args: open?.args ?? {},
          status: failed ? 'failed' : 'completed',
          failureCategory: failed
            ? ((event as { category?: ToolFailureCategory }).category ?? null)
            : null,
          errorCode: failed
            ? ((event as { code?: string }).code ?? null)
            : null,
          error: failed ? ((event as { error?: string }).error ?? null) : null,
          digest: null,
          durationMs: open ? Math.max(0, at - open.startedAt) : 0,
          offloaded: false,
          answeredBy: open?.answeredBy ?? null,
          startedAt: new Date(open?.startedAt ?? at),
          createdAt: new Date(at),
        });
        state.openToolCalls.delete(event.callId);
        return;
      }
      case 'observation': {
        // 工具产出的摘要随落库工件到达：补到同工具最近一条待刷的调用行上。
        const row = [...state.pendingToolCalls]
          .reverse()
          .find(r => r.digest === null && r.name === event.tool);
        if (row && event.digest) row.digest = event.digest;
        return;
      }
      case 'context_compacted':
        state.sinceCompaction = 0;
        state.compactions += 1;
        state.pendingCompaction = {
          ...(state.pendingCompaction ?? {}),
          scope: String((event as { scope?: unknown }).scope ?? ''),
          beforeTokens: Number(
            (event as { beforeTokens?: unknown }).beforeTokens ?? 0,
          ),
          afterTokens: Number(
            (event as { afterTokens?: unknown }).afterTokens ?? 0,
          ),
        };
        return;
      case 'compact':
        if (state.pendingCompaction) {
          state.pendingCompactions.push({
            id: generateId('cmp'),
            runId: state.info.runId,
            stepSeq: state.step?.seq ?? 0,
            scope: state.pendingCompaction.scope ?? '',
            cutSeq: Number((event as { cut?: unknown }).cut ?? 0),
            beforeTokens: state.pendingCompaction.beforeTokens ?? 0,
            afterTokens: state.pendingCompaction.afterTokens ?? 0,
            archivePath:
              (event as { archivePath?: string }).archivePath ?? null,
            modelCallId: state.pendingCompaction.modelCallId ?? null,
            durationMs: state.pendingCompaction.durationMs ?? 0,
            createdAt: new Date(at),
          });
        }
        state.pendingCompaction = null;
        return;
      case 'thought':
      case 'text_chunk':
        if (!state.firstChunkAt) state.firstChunkAt = new Date(at);
        return;
      case 'final':
        state.outcome = {
          status: 'completed',
          endErrorCode: null,
          cancelSource: null,
        };
        return;
      case 'cancelled':
        state.outcome = this.cancelOutcome(event.reason);
        return;
      case 'error':
        state.outcome = {
          status:
            event.code && INFRA_ERROR_CODES.has(event.code)
              ? 'interrupted'
              : 'failed',
          endErrorCode: event.code ?? 'internal',
          cancelSource: null,
        };
        return;
      default:
    }
  }

  private cancelOutcome(reason: string): RunOutcome {
    if (/lease lost/i.test(reason)) {
      return {
        status: 'interrupted',
        endErrorCode: null,
        cancelSource: 'watchdog',
      };
    }
    if (/parent/i.test(reason)) {
      return {
        status: 'cancelled',
        endErrorCode: null,
        cancelSource: 'parent',
      };
    }
    return { status: 'cancelled', endErrorCode: null, cancelSource: 'user' };
  }

  /** 关步：按标记与运行器量的 io 算九段，余数进 other，连同本步的调用行一起排队写。 */
  private closeStep(state: RunState, closeAt: number): void {
    const s = state.step;
    if (!s) return;
    state.step = null;
    const closeMark: Mark = { at: closeAt, seq: clock };
    const m = s.marks;
    // 标记与 io 都带进程内序号：一段 = 两个标记之间，窗口内的 io 从这段里扣——按序号分，同一毫秒也不重不漏。
    let cursorAt = s.start.at;
    let cursorSeq = s.start.seq;
    const seg = (end: Mark | undefined): number => {
      if (!end) return 0;
      const io = s.io.reduce(
        (sum, e) => (e.seq > cursorSeq && e.seq <= end.seq ? sum + e.ms : sum),
        0,
      );
      const span = Math.max(0, end.at - cursorAt);
      cursorAt = end.at;
      cursorSeq = end.seq;
      return span - io;
    };
    const projectMs = seg(m.projected);
    let otherMs = seg(m.chatStart);
    const chatWallMs = seg(m.chatDone ?? (m.chatStart ? closeMark : undefined));
    const chatTtftMs =
      s.chatTtftMs === null ? chatWallMs : Math.min(s.chatTtftMs, chatWallMs);
    const chatStreamMs = chatWallMs - chatTtftMs;
    otherMs += seg(m.committed ?? m.parseFailed ?? closeMark);
    const parsedAt = m.parsed ?? m.parseFailed;
    const parseMs = seg(parsedAt);
    const guardMs = seg(m.reviewed);
    const toolsMs = seg(m.toolsDone);
    otherMs += seg(closeMark);
    const persistMs = s.io.reduce(
      (sum, e) => (e.kind === 'persist' ? sum + e.ms : sum),
      0,
    );
    const pushMs = s.io.reduce(
      (sum, e) => (e.kind === 'push' ? sum + e.ms : sum),
      0,
    );
    const totalMs = closeAt - s.start.at;

    const step: RunStep = {
      id: generateId('stp'),
      runId: state.info.runId,
      seq: s.seq,
      startedAt: new Date(s.start.at),
      totalMs,
      projectMs,
      chatTtftMs,
      chatStreamMs,
      parseMs,
      guardMs,
      toolsMs,
      persistMs,
      pushMs,
      otherMs,
      viewTokens: s.meta.viewTokens ?? 0,
      viewWindowTokens: s.meta.viewWindowTokens ?? 0,
      stepsSinceCompaction: s.stepsSinceCompaction,
      emptyResponse: s.meta.emptyResponse === true,
      parseFailed: s.meta.parseFailed === true,
      parseError: s.meta.parseError ?? null,
      rawText:
        s.meta.rawText != null
          ? s.meta.rawText.slice(0, observabilityPolicy.rawTextMaxChars)
          : null,
      guardDecision: s.meta.guardDecision ?? 'pass',
      guardGate: s.meta.guardGate ?? null,
      slowQueries: s.slowQueries,
    };
    const toolCalls = state.pendingToolCalls;
    const compactions = state.pendingCompactions;
    state.pendingToolCalls = [];
    state.pendingCompactions = [];
    this.enqueue(state, async () => {
      await this.repo.insertSteps([step]);
      await this.repo.insertToolCalls(toolCalls);
      await this.repo.insertCompactions(compactions);
    });
  }

  private enqueue(state: RunState, task: () => Promise<unknown>): void {
    state.chain = state.chain
      .then(task)
      .then(() => undefined)
      .catch(err => this.onLoss(state.info.runId, err));
  }

  private async flush(state: RunState): Promise<void> {
    const startedAt = Date.now();
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<void>(resolve => {
      timer = setTimeout(resolve, observabilityPolicy.flushTimeoutMs);
    });
    await Promise.race([state.chain, timeout]);
    clearTimeout(timer);
    this.lastFlushMs = Date.now() - startedAt;
  }

  private onLoss(runId: string, err: unknown): void {
    this.recordsLost += 1;
    this.logger.error(`Observability record lost (run ${runId})`, {
      error: err,
    });
  }
}
