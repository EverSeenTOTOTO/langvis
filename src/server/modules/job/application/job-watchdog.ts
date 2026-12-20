import {
  Inject,
  Injectable,
  OnApplicationShutdown,
  Optional,
} from '@nestjs/common';
import type { RunEvent } from '@/shared/types/events';
import type { Job, JobTerminalStatus } from '@/shared/types/job';
import { JOB_CHANNELS, JOB_STREAM } from '../job.di-tokens';
import type { JobChannels } from '../domain/port/job-channels.port';
import type { JobStreamStore } from '../domain/port/job-stream.port';
import type {
  ConversationServicePort,
  JobRepositoryPort,
} from '@/server/modules/conversation/contracts';
import { CONVERSATION_SERVICE } from '@/server/modules/conversation/contracts';
import { JOB_REPOSITORY } from '@/server/modules/conversation/conversation.di-tokens';
import { extractPartial } from './job-runner';
import { jobPolicy } from '../domain/job-policy';
import { jobHealth } from '@/server/shared/job-health';
import { OBSERVABILITY_PORT } from '@/server/modules/observability/observability.di-tokens';
import {
  nullObservability,
  type ObservabilityPort,
} from '@/server/modules/observability/domain/port/observability.port';
import { signals } from '@/server/shared/signal';
import { TraceContext } from '@/server/utils/trace-context';
import { recordErr, stripStack } from '@/server/utils/record-err';

// 看门狗:租约过期的 running 作业原子收敛(worker 死亡/失联)。带取消标记 → cancelled,否则 interrupted。
// 每个实例都在跑,收敛是带守卫的 UPDATE——谁先到谁处理,天然只发生一次。
@Injectable()
export class JobWatchdog implements OnApplicationShutdown {
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    @Inject(JOB_REPOSITORY) private readonly jobRepo: JobRepositoryPort,
    @Inject(JOB_STREAM) private readonly stream: JobStreamStore,
    @Inject(JOB_CHANNELS) private readonly channels: JobChannels,
    @Inject(CONVERSATION_SERVICE)
    private readonly conversation: ConversationServicePort,
    @Optional()
    @Inject(OBSERVABILITY_PORT)
    private readonly observability: ObservabilityPort = nullObservability,
  ) {}

  start(): void {
    this.timer = setInterval(() => void this.tick(), jobPolicy.watchdogMs);
    this.timer.unref();
  }

  /** 看门狗没有请求上下文：自生成追踪标识进入，日志不缺字段。 */
  tick(): Promise<void> {
    return TraceContext.runBackground(() => this.sweep());
  }

  private async sweep(): Promise<void> {
    const reclaimed = await this.jobRepo.reclaimExpired(new Date());
    for (const job of reclaimed) {
      try {
        await this.close(job);
      } catch (err) {
        recordErr('job', err, { jobId: job.id, phase: 'closeout' });
      }
    }
  }

  private async close(job: Job): Promise<void> {
    // reclaimExpired 只返回终态行(cancelled / interrupted)。
    const status = job.status as JobTerminalStatus;
    // 收回是系统替作业收尾，不是失败：warn，文案照实；带上作业的追踪标识与运行 id，日志与记录器都挂到那次请求上。
    recordErr(
      'job',
      stripStack(new Error(job.reason ?? status)),
      {
        jobId: job.id,
        runId: job.id,
        status,
        ...(job.traceId && { traceId: job.traceId }),
      },
      {
        level: 'warn',
        message: `Job ${job.id} reclaimed → ${status} (${job.reason ?? ''})`,
      },
    );
    const partial =
      status === 'interrupted'
        ? await extractPartial(this.stream, job.id)
        : undefined;
    await this.conversation.recordTerminal(job, partial);
    // 停在 running 的运行记录收成 interrupted；健康快照记下最近一次收回。
    jobHealth.lastReclaimedAt = new Date();
    signals.emit('job.reclaimed', { jobId: job.id, status });
    await this.observability
      .closeInterrupted(job.id, null)
      .catch(() => undefined);
    const terminal: RunEvent =
      status === 'cancelled'
        ? { type: 'cancelled', reason: job.reason ?? 'cancelled' }
        : { type: 'interrupted', reason: job.reason ?? 'worker lease expired' };
    await this.stream.append(job.id, [
      { ...terminal, runId: job.id, at: Date.now() },
    ]);
    await this.stream
      .expire(job.id, jobPolicy.streamTtlSeconds)
      .catch(() => {});
    await this.channels
      .publishConversation(job.conversationId, {
        kind: 'job_ended',
        jobId: job.id,
        turnId: job.turnId,
        status,
      })
      .catch(() => {});
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  onApplicationShutdown(): void {
    this.stop();
  }
}
