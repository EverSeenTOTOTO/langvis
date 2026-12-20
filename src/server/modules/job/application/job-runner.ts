import { Inject, Injectable } from '@nestjs/common';
import type { Job, JobTerminalStatus } from '@/shared/types/job';
import type { RunEvent } from '@/shared/types/events';
import type {
  StreamEntry,
  JobStreamStore,
} from '../domain/port/job-stream.port';
import type { JobChannels } from '../domain/port/job-channels.port';
import { INSTANCE_ID, JOB_CHANNELS, JOB_STREAM } from '../job.di-tokens';
import {
  AGENT_ENGINE,
  AGENT_PROMPT_PORT,
  type AgentEnginePort,
} from '@/server/modules/agent/agent.di-tokens';
import {
  classifyError,
  type AgentPromptPort,
} from '@/server/modules/agent/contracts';
import {
  CONVERSATION_SERVICE,
  type ConversationEventRepositoryPort,
  type ConversationServicePort,
  type JobRepositoryPort,
} from '@/server/modules/conversation/contracts';
import {
  CONVERSATION_EVENT_REPOSITORY,
  JOB_REPOSITORY,
} from '@/server/modules/conversation/conversation.di-tokens';
import Logger from '@/server/utils/logger';
import {
  INFRA_ERROR_CODES,
  PERSISTED_EVENT_TYPES,
} from '@/shared/types/events';
import { jobPolicy } from '../domain/job-policy';
import { OBSERVABILITY_PORT } from '@/server/modules/observability/observability.di-tokens';
import {
  nullObservability,
  type ObservabilityPort,
} from '@/server/modules/observability/domain/port/observability.port';
import { forkTraceStore, TraceContext } from '@/server/utils/trace-context';
import { recordErr } from '@/server/utils/record-err';
import { signals } from '@/server/shared/signal';
import { Optional } from '@nestjs/common';

// 落库工件(PERSISTED_EVENT_TYPES):引擎已把它追加进日志镜像,这里照常持久化(不进流)。

interface TerminalOutcome {
  status: JobTerminalStatus;
  reason?: string;
  errorCode?: string;
}

// 作业运行器:驱动 agent 引擎,把事件写成"可续传的流 + 落库的事实",并以单事务收尾。
// 持有期间靠租约心跳宣示所有权;租约丢失即停手,收尾交看门狗。
@Injectable()
export class JobRunner {
  private readonly logger = Logger.child({ source: 'JobRunner' });
  /** 本实例正在跑的作业(关停时逐个收尾)。 */
  private readonly running = new Map<string, Promise<void>>();
  /** 租约节律(测试可调小):每 heartbeatMs 续租到 now+leaseMs。 */
  heartbeatMs: number = jobPolicy.heartbeatMs;
  leaseMs: number = jobPolicy.leaseMs;
  /** 作业启动/结束回调(后台任务空闲计时器复位与重新武装)。 */
  onJobStarted: ((conversationId: string) => void) | undefined;
  onJobEnded: ((conversationId: string) => void) | undefined;

  constructor(
    @Inject(AGENT_ENGINE) private readonly engine: AgentEnginePort,
    @Inject(JOB_STREAM) private readonly stream: JobStreamStore,
    @Inject(JOB_CHANNELS) private readonly channels: JobChannels,
    @Inject(CONVERSATION_SERVICE)
    private readonly conversation: ConversationServicePort,
    @Inject(CONVERSATION_EVENT_REPOSITORY)
    private readonly eventRepo: ConversationEventRepositoryPort,
    @Inject(JOB_REPOSITORY) private readonly jobRepo: JobRepositoryPort,
    @Inject(AGENT_PROMPT_PORT)
    private readonly prompt: AgentPromptPort,
    @Inject(INSTANCE_ID) private readonly instanceId: string,
    @Optional()
    @Inject(OBSERVABILITY_PORT)
    private readonly observability: ObservabilityPort = nullObservability,
  ) {}

  /** 后台启动(不 await):调度器认领后调用。 */
  start(job: Job): void {
    const done = this.run(job).catch(err => {
      recordErr('job', err, { jobId: job.id, phase: 'runner' });
      this.running.delete(job.id);
    });
    this.running.set(job.id, done);
  }

  isLocal(jobId: string): boolean {
    return this.running.has(jobId);
  }

  /** 本实例在跑的作业数(调度器据此算并发余量)。 */
  get load(): number {
    return this.running.size;
  }

  /** 关停:取消本实例全部在跑作业并等收尾(有上限)。 */
  async shutdown(reason: string, graceMs: number): Promise<void> {
    for (const jobId of this.running.keys()) {
      this.engine.cancel(jobId, reason);
    }
    if (this.running.size === 0) return;
    await Promise.race([
      Promise.allSettled([...this.running.values()]),
      new Promise(resolve => setTimeout(resolve, graceMs).unref()),
    ]);
  }

  /** 作业行带的追踪标识是这条链路的根：运行内的日志与调用归属都从它来，另一实例认领后接得上。 */
  private run(job: Job): Promise<void> {
    const store = forkTraceStore({
      conversationId: job.conversationId,
      runId: job.id,
      ...(job.traceId && { traceId: job.traceId }),
    });
    return TraceContext.run(store, () => this.drive(job));
  }

  private persisted(
    job: Job,
    rows: Parameters<ConversationEventRepositoryPort['append']>[1],
  ): Promise<unknown> {
    return this.timed(job.id, 'persist', () =>
      this.eventRepo.append(job.conversationId, rows),
    );
  }

  private pushed(job: Job, entries: Parameters<JobStreamStore['append']>[1]) {
    return this.timed(job.id, 'push', () =>
      this.stream.append(job.id, entries),
    );
  }

  /** 落库与推送的耗时由运行器量（它是唯一的落库与分流点），报给记录器从循环的墙钟里扣回。 */
  private async timed<T>(
    runId: string,
    kind: 'persist' | 'push',
    fn: () => Promise<T>,
  ): Promise<T> {
    const startedAt = Date.now();
    try {
      return await fn();
    } finally {
      this.observability.io(runId, kind, Date.now() - startedAt);
    }
  }

  private async drive(job: Job): Promise<void> {
    const startedAt = Date.now();
    let lost = false;
    const stopHeartbeat = this.startHeartbeat(job, () => {
      lost = true;
      this.engine.cancel(job.id, 'lease lost');
    });
    const conversationId = job.conversationId;
    try {
      this.logger.info(
        `Job ${job.id} started (turn ${job.turnId}, attempt ${job.attempt})`,
      );
      this.onJobStarted?.(conversationId);

      const runtimeConfig =
        await this.conversation.resolveRuntimeConfig(conversationId);
      if (!runtimeConfig) {
        await this.finalize(job, startedAt, {
          status: 'failed',
          reason: 'conversation config unavailable',
          errorCode: 'internal',
        });
        return;
      }
      const workDir = await this.conversation.resolveWorkspace(conversationId);
      const loadStartedAt = Date.now();
      const events = await this.eventRepo.findByConversationId(conversationId);
      const loadMs = Date.now() - loadStartedAt;
      const sessionContext =
        await this.conversation.sessionContext(conversationId);
      // 视图 = [规则段, 固定段] + 日志投影 + 末尾的环境块。开头两段在会话内不变——服务商的前缀缓存
      // 才对得上;日期与会话环境每轮都可能变，由引擎垫在视图末尾(不落库)。历史与压缩都在引擎里。
      const generated = this.engine.launch({
        runId: job.id,
        workDir,
        conversationId,
        runtimeConfig,
        prefix: await this.prompt.prefix(runtimeConfig),
        environment: sessionContext ?? undefined,
        events,
        toolSet: this.prompt.buildToolSet(runtimeConfig),
        submittedAt: job.createdAt,
        loadMs,
      });

      let outcome: TerminalOutcome | null = {
        status: 'interrupted',
        reason: 'run ended without a terminal event',
      };
      let pendingText = '';
      let responseId: string | undefined;
      let ttftMs: number | undefined;
      for await (const event of generated) {
        if (lost) {
          outcome = null;
          break;
        }
        if (event.type === 'final') {
          outcome = { status: 'completed' };
          break;
        }
        if (event.type === 'cancelled') {
          outcome = { status: 'cancelled', reason: event.reason };
          break;
        }
        if (event.type === 'error') {
          outcome = {
            status:
              event.code && INFRA_ERROR_CODES.has(event.code)
                ? 'interrupted'
                : 'failed',
            reason: event.error,
            errorCode: event.code,
          };
          break;
        }
        if (
          ttftMs === undefined &&
          (event.type === 'thought' || event.type === 'text_chunk')
        ) {
          ttftMs = Date.now() - startedAt;
        }
        if (event.type === 'round') {
          // 完整轮次先落库再进流:观众不会看到未落库的事实。
          await this.persisted(job, [
            {
              type: 'assistant_output',
              runId: job.id,
              payload: {
                content: event.content,
                ...(event.responseId && { responseId: event.responseId }),
              },
            },
          ]);
          responseId = event.responseId ?? responseId;
          pendingText = '';
        } else if (event.type === 'observation') {
          await this.persisted(job, [
            {
              type: 'tool_result',
              runId: job.id,
              payload: {
                observation: event.content,
                ...(event.tool && { tool: event.tool }),
                ...(event.digest && { digest: event.digest }),
              },
            },
          ]);
        } else if (event.type === 'resource') {
          await this.persisted(job, [
            {
              type: 'resource',
              runId: job.id,
              payload: { handle: event.handle },
            },
          ]);
        } else if (event.type === 'compact') {
          await this.persisted(job, [
            {
              type: 'compact',
              runId: job.id,
              payload: {
                content: event.content,
                cut: event.cut,
                ...(event.archivePath && { archivePath: event.archivePath }),
              },
            },
          ]);
        } else if (event.type === 'text_chunk') {
          pendingText += event.content;
        }
        // 落库工件不进流(客户端不消费,且全文已在事件日志)。
        if (!PERSISTED_EVENT_TYPES.has(event.type)) {
          await this.pushed(job, [event]);
        }
      }

      if (outcome) {
        await this.finalize(job, startedAt, outcome, {
          partial: pendingText || undefined,
          ttftMs,
          upstreamResponseId: responseId,
        });
      }
    } catch (err) {
      const message = (err as Error)?.message ?? String(err);
      const errorCode = classifyError(err);
      recordErr('job', err, { jobId: job.id, code: errorCode, lost });
      if (!lost) {
        await this.finalize(job, startedAt, {
          status: INFRA_ERROR_CODES.has(errorCode) ? 'interrupted' : 'failed',
          reason: message,
          errorCode,
        });
      }
    } finally {
      stopHeartbeat();
      this.running.delete(job.id);
    }
  }

  /** 终态收尾(单一函数):状态迁移与事件同事务 → 用量帧 → 流上追加终态 → 设 TTL → 广播。 */
  private async finalize(
    job: Job,
    startedAt: number,
    outcome: TerminalOutcome,
    extra: {
      partial?: string;
      ttftMs?: number;
      upstreamResponseId?: string;
    } = {},
  ): Promise<void> {
    const conversationId = job.conversationId;
    void startedAt;
    signals.emit('job.ended', { jobId: job.id, status: outcome.status });

    const ok = await this.conversation.finalizeTurn({
      job,
      status: outcome.status,
      reason: outcome.reason,
      errorCode: outcome.errorCode,
      ttftMs: extra.ttftMs,
      upstreamResponseId: extra.upstreamResponseId,
      partial: outcome.status === 'completed' ? undefined : extra.partial,
    });
    if (!ok) {
      // 已被看门狗/取消收敛:终态与流尾由收敛方负责。
      this.logger.warn(
        `Job ${job.id} finalize skipped — job already reclaimed`,
      );
      return;
    }

    // 终态已落库:发一帧最新用量,状态条不必等重连才更新。
    const usage = await this.conversation
      .usageFrame(conversationId)
      .catch(() => null);
    if (usage) {
      await this.channels
        .publishConversation(conversationId, { kind: 'frame', frame: usage })
        .catch(() => {});
    }

    const terminalEvent: RunEvent =
      outcome.status === 'completed'
        ? { type: 'final' }
        : outcome.status === 'cancelled'
          ? { type: 'cancelled', reason: outcome.reason ?? 'cancelled' }
          : outcome.status === 'interrupted'
            ? { type: 'interrupted', reason: outcome.reason ?? 'interrupted' }
            : {
                type: 'error',
                error: outcome.reason ?? 'generation failed',
                ...(outcome.errorCode && { code: outcome.errorCode as never }),
              };
    await this.pushed(job, [
      { ...terminalEvent, runId: job.id, at: Date.now() },
    ]);
    await this.stream
      .expire(job.id, jobPolicy.streamTtlSeconds)
      .catch(err =>
        this.logger.warn(`Job ${job.id} stream expire failed: ${err}`),
      );
    await this.channels
      .publishConversation(conversationId, {
        kind: 'job_ended',
        jobId: job.id,
        turnId: job.turnId,
        status: outcome.status,
      })
      .catch(err => this.logger.warn(`job_ended publish failed: ${err}`));
    this.logger.info(`Job ${job.id} → ${outcome.status}`);
    this.onJobEnded?.(conversationId);
  }

  private startHeartbeat(job: Job, onLost: () => void): () => void {
    const timer = setInterval(() => {
      void this.jobRepo
        .heartbeat(job.id, this.instanceId, new Date(Date.now() + this.leaseMs))
        .then(ok => {
          if (!ok) onLost();
        })
        .catch(err =>
          this.logger.warn(`Job ${job.id} heartbeat error: ${err}`),
        );
    }, this.heartbeatMs);
    timer.unref();
    return () => clearInterval(timer);
  }
}

/** 读出流上在途轮次的半截文本(最后一个 round 之后的 text_chunk)——看门狗收敛时保留中断位置。 */
export async function extractPartial(
  stream: JobStreamStore,
  jobId: string,
): Promise<string | undefined> {
  let since: string | undefined;
  let partial = '';
  for (;;) {
    const entries: StreamEntry[] = await stream.read(jobId, {
      since,
      count: 1000,
    });
    if (entries.length === 0) break;
    for (const { event } of entries) {
      if (event.type === 'round') partial = '';
      else if (event.type === 'text_chunk') partial += event.content;
    }
    since = entries[entries.length - 1]!.seq;
    if (entries.length < 1000) break;
  }
  return partial || undefined;
}
