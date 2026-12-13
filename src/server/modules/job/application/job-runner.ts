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
  type ConversationConfig,
  type ConversationEventRepositoryPort,
  type ConversationServicePort,
  type JobRepositoryPort,
} from '@/server/modules/conversation/contracts';
import {
  CONVERSATION_EVENT_REPOSITORY,
  JOB_REPOSITORY,
} from '@/server/modules/conversation/conversation.di-tokens';
import {
  MODEL_REGISTRY_PORT,
  type ModelRegistryPort,
} from '@/server/infrastructure/model-registry.port';
import { assembleSeed } from '@/server/shared/context';
import { formatToday } from '@/shared/utils';
import { jobMetrics } from './metrics';
import Logger from '@/server/utils/logger';

const HEARTBEAT_MS = 3_000;
const LEASE_MS = 10_000;
/** 终态后流的保留窗口:窗口内断线重连仍可续传到终态;过期后客户端走快照。 */
const STREAM_TTL_SECONDS = 24 * 60 * 60;

/** 上游基础设施类错误码:连接中断/超时/限流——归 interrupted(可重试),其余归 failed。 */
const INFRA_ERROR_CODES = new Set(['provider', 'timeout', 'rate_limited']);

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
  heartbeatMs = HEARTBEAT_MS;
  leaseMs = LEASE_MS;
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
    @Inject(MODEL_REGISTRY_PORT)
    private readonly modelRegistry: ModelRegistryPort,
    @Inject(INSTANCE_ID) private readonly instanceId: string,
  ) {}

  /** 后台启动(不 await):调度器认领后调用。 */
  start(job: Job): void {
    const done = this.run(job).catch(err => {
      this.logger.error(`Job ${job.id} runner crashed: ${err}`);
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

  private async run(job: Job): Promise<void> {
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
      const events = await this.eventRepo.findByConversationId(conversationId);
      const seed = assembleSeed(events, {
        systemPrompt: await this.prompt.getSystemPrompt(),
        today: formatToday(),
        contextSize: this.modelRegistry.resolveContextSize(runtimeConfig),
      });

      const generated = this.engine.launch({
        runId: job.id,
        workDir,
        conversationId,
        runtimeConfig,
        seed: seed.messages,
        seedBase: seed.base,
        toolSet: this.prompt.buildToolSet(),
        interactive: true,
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
          await this.eventRepo.append(conversationId, [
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
          await this.eventRepo.append(conversationId, [
            {
              type: 'tool_result',
              runId: job.id,
              payload: { observation: event.content },
            },
          ]);
        } else if (event.type === 'snapshot') {
          await this.eventRepo.append(conversationId, [
            {
              type: 'run_snapshot',
              runId: job.id,
              payload: { content: event.content },
            },
          ]);
        } else if (event.type === 'text_chunk') {
          pendingText += event.content;
        }
        // 落库工件不进流(客户端不消费,且全文已在事件日志)。
        if (
          event.type !== 'round' &&
          event.type !== 'observation' &&
          event.type !== 'snapshot'
        ) {
          await this.stream.append(job.id, [event]);
        }
      }

      if (outcome) {
        await this.finalize(job, startedAt, outcome, {
          partial: pendingText || undefined,
          ttftMs,
          upstreamResponseId: responseId,
          runtimeConfig,
        });
      }
    } catch (err) {
      const message = (err as Error)?.message ?? String(err);
      this.logger.error(`Job ${job.id} aborted: ${message}`);
      if (!lost) {
        const errorCode = classifyError(err);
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

  /** 终态收尾(单一函数):turn-end 维护 → 状态迁移与事件同事务 → 流上追加终态 → 设 TTL → 广播。 */
  private async finalize(
    job: Job,
    startedAt: number,
    outcome: TerminalOutcome,
    extra: {
      partial?: string;
      ttftMs?: number;
      upstreamResponseId?: string;
      /** 种子装配时已解析的配置(免二次读库);缺省才回查。 */
      runtimeConfig?: ConversationConfig | null;
    } = {},
  ): Promise<void> {
    const conversationId = job.conversationId;
    jobMetrics.ttftMs.record(extra.ttftMs ?? 0);
    jobMetrics.durationMs.record(Date.now() - startedAt);
    jobMetrics.terminal.add(1, { status: outcome.status, job: job.id });
    if (outcome.status === 'failed') {
      jobMetrics.upstreamErrors.add(1, {
        code: outcome.errorCode ?? 'unknown',
      });
    }

    // 先维护再终态:下一个作业只有在本作业终态后才会被认领,故其种子必能看到折叠结果。
    try {
      const runtimeConfig =
        extra.runtimeConfig !== undefined
          ? extra.runtimeConfig
          : await this.conversation
              .resolveRuntimeConfig(conversationId)
              .catch(() => null);
      if (runtimeConfig) {
        const frames = await this.conversation.runTurnEndMaintenance(
          conversationId,
          runtimeConfig,
        );
        for (const frame of frames) {
          if (frame.type === 'conversation_usage') {
            await this.channels.publishConversation(conversationId, {
              kind: 'frame',
              frame,
            });
          }
        }
      }
    } catch (err) {
      this.logger.warn(
        `Job ${job.id} turn-end maintenance failed: ${(err as Error)?.message ?? err}`,
      );
    }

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
    await this.stream.append(job.id, [
      { ...terminalEvent, runId: job.id, at: Date.now() },
    ]);
    await this.stream
      .expire(job.id, STREAM_TTL_SECONDS)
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
