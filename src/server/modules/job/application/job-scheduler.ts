import { Inject, Injectable, OnApplicationShutdown } from '@nestjs/common';
import { signals } from '@/server/shared/signal';
import { INSTANCE_ID, JOB_CHANNELS } from '../job.di-tokens';
import type { JobChannels } from '../domain/port/job-channels.port';
import {
  CONVERSATION_SERVICE,
  type ConversationServicePort,
  type JobRepositoryPort,
} from '@/server/modules/conversation/contracts';
import { JOB_REPOSITORY } from '@/server/modules/conversation/conversation.di-tokens';
import { jobMetrics } from './metrics';
import { JobRunner } from './job-runner';
import Logger from '@/server/utils/logger';

const SWEEP_MS = 1_000;
const LEASE_MS = 10_000;
const CLAIM_BATCH = 8;

// 调度器:认领 pending 作业。收到"新作业入队"信号立即尝试,周期清扫兜底
// (别的实例入队的、或入队方在认领前挂掉的)。认领是带守卫的原子更新——多实例并发安全。
@Injectable()
export class JobScheduler implements OnApplicationShutdown {
  private readonly logger = Logger.child({ source: 'JobScheduler' });
  private maxConcurrent = Number(process.env.LANGVIS_MAX_CONCURRENT_JOBS ?? 4);
  private sweeping = false;
  private dirty = false;
  private stopped = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly unsubscribe: () => void;

  constructor(
    @Inject(JOB_REPOSITORY) private readonly jobRepo: JobRepositoryPort,
    @Inject(JOB_CHANNELS) private readonly channels: JobChannels,
    @Inject(JobRunner) private readonly runner: JobRunner,
    @Inject(INSTANCE_ID) private readonly instanceId: string,
    @Inject(CONVERSATION_SERVICE)
    private readonly conversation: ConversationServicePort,
  ) {
    this.unsubscribe = signals.on('jobs.pending', () => this.kick());
  }

  start(): void {
    this.timer = setInterval(() => this.kick(), SWEEP_MS);
    this.timer.unref();
  }

  kick(): void {
    if (this.stopped) return;
    if (this.sweeping) {
      this.dirty = true;
      return;
    }
    this.sweeping = true;
    void (async () => {
      try {
        do {
          this.dirty = false;
          await this.sweep();
        } while (this.dirty && !this.stopped);
      } catch (err) {
        this.logger.warn(`sweep failed: ${(err as Error)?.message ?? err}`);
      } finally {
        this.sweeping = false;
      }
    })();
  }

  private async sweep(): Promise<void> {
    const capacity = this.maxConcurrent - this.runner.load;
    const candidates = await this.jobRepo.findClaimable(
      Math.max(capacity, 0) + CLAIM_BATCH,
    );
    jobMetrics.setQueueDepth(candidates.length);
    let claimedCount = 0;
    for (const candidate of candidates) {
      if (this.stopped || claimedCount >= capacity) return;
      // 认领与其用户消息入日志同事务(会话侧保证);失败 = 被别的实例拿走 / 同会话已有 running。
      const claimed = await this.conversation.claimJob(
        candidate,
        this.instanceId,
        new Date(Date.now() + LEASE_MS),
      );
      if (!claimed) continue;
      claimedCount++;
      await this.channels.publishConversation(claimed.conversationId, {
        kind: 'job_started',
        jobId: claimed.id,
        turnId: claimed.turnId,
        attempt: claimed.attempt,
      });
      this.runner.start(claimed);
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.unsubscribe();
  }

  onApplicationShutdown(): void {
    this.stop();
  }
}
