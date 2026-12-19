import { Inject, Injectable, OnApplicationShutdown } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import type { Job } from '@/shared/types/job';
import type {
  ControlMessage,
  ControlReply,
  JobChannels,
} from '../domain/port/job-channels.port';
import { JOB_CHANNELS } from '../job.di-tokens';
import {
  AGENT_ENGINE,
  type AgentEnginePort,
  type InputSubmitResult,
} from '@/server/modules/agent/agent.di-tokens';
import type { JobRepositoryPort } from '@/server/modules/conversation/contracts';
import { JOB_REPOSITORY } from '@/server/modules/conversation/conversation.di-tokens';
import Logger from '@/server/utils/logger';
import { jobPolicy } from '../domain/job-policy';

type InputStatus = {
  exists: boolean;
  submitted: boolean;
  message: string;
  schema: unknown;
} | null;

// 作业控制面:取消与 HITL 提交路由到"持有该作业的实例"。本实例持有 → 直达引擎;
// 否则经控制通道发布(取消无需应答;HITL 请求/应答,超时按作业不在任何实例处理)。
@Injectable()
export class JobControl implements OnApplicationShutdown {
  private readonly logger = Logger.child({ source: 'JobControl' });
  private readonly unsubscribe: () => void;

  constructor(
    @Inject(AGENT_ENGINE) private readonly engine: AgentEnginePort,
    @Inject(JOB_CHANNELS) private readonly channels: JobChannels,
    @Inject(JOB_REPOSITORY) private readonly jobRepo: JobRepositoryPort,
  ) {
    this.unsubscribe = this.channels.onControl(message => {
      try {
        this.handle(message);
      } catch (err) {
        this.logger.warn(`control message failed: ${err}`);
      }
    });
  }

  private handle(message: ControlMessage): void {
    switch (message.kind) {
      case 'cancel':
        this.engine.cancel(message.jobId, message.reason);
        return;
      case 'input': {
        const result = this.engine.submitInput(
          message.jobId,
          message.data,
          message.action,
          message.requestId,
        );
        void this.channels.publishReply(message.replyTo, { ok: true, result });
        return;
      }
      case 'input_status': {
        const result = this.engine.inputStatus(
          message.jobId,
          message.requestId,
        );
        void this.channels.publishReply(message.replyTo, { ok: true, result });
      }
    }
  }

  /** 取消:本实例持有则直达;否则通知持有者(无人应答时由看门狗按 cancelRequested 收敛为 cancelled)。 */
  requestCancel(job: Job, reason: string): void {
    if (this.engine.cancel(job.id, reason)) return;
    void this.channels
      .publishControl(job.id, { kind: 'cancel', jobId: job.id, reason })
      .catch(err => this.logger.warn(`cancel publish failed: ${err}`));
  }

  async submitInput(
    jobId: string,
    data: unknown,
    action: 'submit' | 'cancel',
    requestId?: string,
  ): Promise<InputSubmitResult> {
    const local = this.engine.submitInput(jobId, data, action, requestId);
    if (local !== 'not_found') return local;
    // 不在本实例:作业必须仍在跑且租约有效,否则视为不存在。
    const job = await this.jobRepo.findById(jobId);
    if (
      !job ||
      job.status !== 'running' ||
      (job.leaseExpiresAt?.getTime() ?? 0) <= Date.now()
    ) {
      return 'not_found';
    }
    const reply = (await this.channels.requestControl(
      jobId,
      {
        kind: 'input',
        jobId,
        data,
        action,
        ...(requestId && { requestId }),
        replyTo: `reply:${randomUUID()}`,
      },
      jobPolicy.controlRequestTimeoutMs,
    )) as ControlReply | null;
    return reply?.ok ? (reply.result as InputSubmitResult) : 'not_found';
  }

  async inputStatus(jobId: string, requestId?: string): Promise<InputStatus> {
    const local = this.engine.inputStatus(jobId, requestId);
    if (local !== null) return local;
    const job = await this.jobRepo.findById(jobId);
    if (
      !job ||
      job.status !== 'running' ||
      (job.leaseExpiresAt?.getTime() ?? 0) <= Date.now()
    ) {
      return null;
    }
    const reply = (await this.channels.requestControl(
      jobId,
      {
        kind: 'input_status',
        jobId,
        ...(requestId && { requestId }),
        replyTo: `reply:${randomUUID()}`,
      },
      jobPolicy.controlRequestTimeoutMs,
    )) as ControlReply | null;
    return reply?.ok ? (reply.result as InputStatus) : null;
  }

  onApplicationShutdown(): void {
    this.unsubscribe();
  }
}
