import { Inject, Injectable, OnApplicationShutdown } from '@nestjs/common';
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
import { jobMetrics } from './metrics';
import Logger from '@/server/utils/logger';
import { jobPolicy } from '../domain/job-policy';

// 看门狗:租约过期的 running 作业原子收敛(worker 死亡/失联)。带取消标记 → cancelled,否则 interrupted。
// 每个实例都在跑,收敛是带守卫的 UPDATE——谁先到谁处理,天然只发生一次。
@Injectable()
export class JobWatchdog implements OnApplicationShutdown {
  private readonly logger = Logger.child({ source: 'JobWatchdog' });
  private timer: ReturnType<typeof setInterval> | undefined;

  constructor(
    @Inject(JOB_REPOSITORY) private readonly jobRepo: JobRepositoryPort,
    @Inject(JOB_STREAM) private readonly stream: JobStreamStore,
    @Inject(JOB_CHANNELS) private readonly channels: JobChannels,
    @Inject(CONVERSATION_SERVICE)
    private readonly conversation: ConversationServicePort,
  ) {}

  start(): void {
    this.timer = setInterval(() => void this.tick(), jobPolicy.watchdogMs);
    this.timer.unref();
  }

  async tick(): Promise<void> {
    const reclaimed = await this.jobRepo.reclaimExpired(new Date());
    for (const job of reclaimed) {
      try {
        await this.close(job);
      } catch (err) {
        this.logger.error(
          `reclaimed job ${job.id} closeout failed: ${(err as Error)?.message ?? err}`,
        );
      }
    }
  }

  private async close(job: Job): Promise<void> {
    // reclaimExpired 只返回终态行(cancelled / interrupted)。
    const status = job.status as JobTerminalStatus;
    this.logger.warn(`Job ${job.id} reclaimed → ${status} (${job.reason})`);
    jobMetrics.leaseReclaimed.add(1, { status });
    jobMetrics.terminal.add(1, { status, job: job.id });
    const partial =
      status === 'interrupted'
        ? await extractPartial(this.stream, job.id)
        : undefined;
    await this.conversation.recordTerminal(job, partial);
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
