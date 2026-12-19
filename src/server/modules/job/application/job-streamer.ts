import { Inject, Injectable, OnApplicationShutdown } from '@nestjs/common';
import type { Request, Response } from 'express';
import type { EnrichedEvent, StreamFrame } from '@/shared/types/events';
import {
  compareSeq,
  isTerminalEvent,
  type JobStreamStore,
  type StreamEntry,
} from '../domain/port/job-stream.port';
import type {
  ConversationNotice,
  JobChannels,
} from '../domain/port/job-channels.port';
import { JOB_CHANNELS, JOB_STREAM } from '../job.di-tokens';
import {
  CONVERSATION_SERVICE,
  type ConversationServicePort,
  type JobRepositoryPort,
} from '@/server/modules/conversation/contracts';
import { JOB_REPOSITORY } from '@/server/modules/conversation/conversation.di-tokens';
import Logger from '@/server/utils/logger';
import { TraceContext } from '@/server/utils/trace-context';
import { jobPolicy } from '../domain/job-policy';

/** 游标已被流裁剪甩在头之前——中间条目不可回放。'0' = 从头回放,永远有效。 */
const isBehindHead = (cursor: string, first: string | null): boolean =>
  first !== null && cursor !== '0' && compareSeq(cursor, first) < 0;

type SSEResponse = Response & { flush?: () => void };

export interface AttachParams {
  conversationId: string;
  req: Request;
  res: SSEResponse;
  /** 客户端续传游标:已处理到 sinceSeq(含);从其后补发。 */
  since?: { jobId: string; seq: string };
}

// 流端点:每条 SSE 连接是独立的"观众",自带游标从作业流回放 + 尾随(阻塞读),
// 并订阅会话通知获知新作业开始。快照与流不重叠——进行中 turn 的 assistant 侧只从这里来。
@Injectable()
export class JobStreamer implements OnApplicationShutdown {
  private readonly logger = Logger.child({ source: 'JobStreamer' });
  private readonly connections = new Set<JobConnection>();
  /** 空闲多久回收连接(测试可调小)。 */
  idleCloseMs: number = jobPolicy.idleCloseMs;

  constructor(
    @Inject(JOB_STREAM) private readonly stream: JobStreamStore,
    @Inject(JOB_CHANNELS) private readonly channels: JobChannels,
    @Inject(CONVERSATION_SERVICE)
    private readonly conversation: ConversationServicePort,
    @Inject(JOB_REPOSITORY) private readonly jobRepo: JobRepositoryPort,
  ) {}

  attach(params: AttachParams): void {
    const connection = new JobConnection(
      params,
      this.stream,
      this.channels,
      this.conversation,
      this.jobRepo,
      this.idleCloseMs,
    );
    this.connections.add(connection);
    void connection
      .run()
      .catch(err =>
        this.logger.warn(
          `stream connection ended: ${(err as Error)?.message ?? err}`,
        ),
      )
      .finally(() => this.connections.delete(connection));
  }

  onApplicationShutdown(): void {
    for (const connection of this.connections) connection.close();
  }
}

class JobConnection {
  private closed = false;
  /** 正在尾随的作业;null = 空闲,等会话通知。 */
  private jobId: string | null = null;
  private turnId: string | null = null;
  /** 已下发到的流位置(开区间:下次从其后读)。 */
  private cursor = '0';
  /** 续传的是已终态作业:读到头即回空闲(不会有终态事件来清场)。 */
  private drainingFinished = false;
  /** 进入空闲的时刻;null = 正在跟流(或尚未空闲过)。 */
  private idleSince: number | null = null;
  private pendingStart: Extract<
    ConversationNotice,
    { kind: 'job_started' }
  > | null = null;
  private wake: (() => void) | null = null;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private readonly unsubscribes: Array<() => void> = [];

  constructor(
    private readonly params: AttachParams,
    private readonly stream: JobStreamStore,
    private readonly channels: JobChannels,
    private readonly conversation: ConversationServicePort,
    private readonly jobRepo: JobRepositoryPort,
    private readonly idleCloseMs: number,
  ) {}

  async run(): Promise<void> {
    const { req, res } = this.params;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      // 反代禁缓冲:否则增量帧被 nginx 攒包,流式体验丢失。
      'X-Accel-Buffering': 'no',
    });
    res.flush?.();
    res.on('close', () => this.close());
    req.on('error', () => this.close());
    this.pingTimer = setInterval(
      () => this.writeRaw(': ping\n\n'),
      jobPolicy.keepaliveMs,
    );
    this.pingTimer.unref();

    this.write({ type: 'connected' });
    this.unsubscribes.push(
      this.channels.onConversation(this.params.conversationId, notice =>
        this.onNotice(notice),
      ),
    );
    const usage = await this.conversation
      .usageFrame(this.params.conversationId)
      .catch(() => null);
    if (usage) this.write(usage);
    await this.resolveInitial();

    const reader = await this.stream.openReader();
    try {
      while (!this.closed) {
        if (this.pendingStart) {
          this.beginJob(this.pendingStart);
          this.pendingStart = null;
        }
        if (this.jobId) {
          const entries = await reader.read(
            this.jobId,
            this.cursor,
            jobPolicy.readBlockMs,
          );
          if (this.closed) break;
          if (entries.length > 0) {
            this.forward(entries);
            continue;
          }
          if (this.drainingFinished) {
            this.jobId = null;
            this.drainingFinished = false;
          }
        } else {
          await this.sleep(jobPolicy.idleSleepMs);
          // 空闲回收:没有在途作业的连接不值得长期持有(客户端转轮询,有作业再挂流)。
          this.idleSince ??= Date.now();
          if (Date.now() - this.idleSince >= this.idleCloseMs) {
            this.write({ type: 'idle_close' });
            this.close();
          }
        }
      }
    } finally {
      await reader.close();
      for (const unsubscribe of this.unsubscribes) unsubscribe();
    }
  }

  /** 挂载时的作业定位:活跃作业 → 回放/续传;游标指向刚结束的作业 → 补完尾巴;否则请客户端重拉快照。 */
  private async resolveInitial(): Promise<void> {
    const { conversationId, since } = this.params;
    const active = await this.conversation.activeJob(conversationId);
    if (active) {
      this.write({
        type: 'job',
        jobId: active.jobId,
        turnId: active.turnId,
        status: active.status,
        attempt: active.attempt,
      });
      this.jobId = active.jobId;
      this.turnId = active.turnId;
      this.bindTrace(active.jobId, active.turnId);
      if (
        active.status === 'running' &&
        since?.jobId === active.jobId &&
        since.seq
      ) {
        const first = await this.stream.firstSeq(active.jobId);
        if (isBehindHead(since.seq, first)) {
          // 游标低于流头:中间条目已被裁剪,只能从头回放——客户端须重置在途渲染。
          this.write({ type: 'resync', reason: 'stream trimmed below cursor' });
        } else {
          this.cursor = since.seq;
        }
      }
      return;
    }

    if (since?.jobId && since.seq) {
      const job = await this.jobRepo.findById(since.jobId);
      const first = job ? await this.stream.firstSeq(since.jobId) : null;
      if (
        job &&
        job.conversationId === conversationId &&
        first !== null &&
        !isBehindHead(since.seq, first)
      ) {
        this.turnId = job.turnId;
        this.jobId = job.id;
        this.bindTrace(job.id, job.turnId);
        this.cursor = since.seq;
        this.drainingFinished = true;
        return;
      }
    }
    if (since?.jobId && since.seq) {
      this.write({ type: 'resync', reason: 'job stream expired' });
    }
  }

  /** 挂流时把归属写回请求上下文：这条流连接属于哪一轮、哪个作业（请求结束落 request_traces）。 */
  private bindTrace(jobId: string, turnId: string): void {
    if (TraceContext.get()) TraceContext.update({ jobId, turnId });
  }

  private onNotice(notice: ConversationNotice): void {
    switch (notice.kind) {
      case 'job_started':
        if (notice.jobId === this.jobId) {
          this.turnId = notice.turnId;
          this.drainingFinished = false;
          this.write({ ...notice, type: 'job', status: 'running' });
        } else {
          this.pendingStart = notice;
        }
        this.wakeUp();
        return;
      case 'queued':
        this.write({
          type: 'queued',
          content: notice.content,
          assistantMessageId: notice.turnId,
        });
        return;
      case 'frame':
        this.write(notice.frame);
        return;
      default:
    }
  }

  private beginJob(notice: {
    jobId: string;
    turnId: string;
    attempt: number;
  }): void {
    this.idleSince = null;
    this.jobId = notice.jobId;
    this.turnId = notice.turnId;
    this.cursor = '0';
    this.drainingFinished = false;
    this.write({ ...notice, type: 'job', status: 'running' });
  }

  private forward(entries: StreamEntry[]): void {
    const events: EnrichedEvent[] = [];
    let last: StreamEntry | undefined;
    for (const entry of entries) {
      last = entry;
      if (entry.event.type === 'loop_usage') {
        this.write({
          type: 'loop_usage',
          runId: this.jobId!,
          used: entry.event.used,
          total: entry.event.total,
        });
      } else {
        events.push({ ...entry.event, seq: entry.seq });
      }
      if (isTerminalEvent(entry.event)) break;
    }
    if (events.length > 0) {
      this.write({
        type: 'run_events',
        messageId: this.turnId ?? '',
        runId: this.jobId!,
        events,
      });
    }
    this.cursor = last!.seq;
    if (isTerminalEvent(last!.event)) {
      this.jobId = null;
      this.turnId = null;
      this.cursor = '0';
    }
  }

  private write(frame: StreamFrame): void {
    this.writeRaw(`data: ${JSON.stringify(frame)}\n\n`);
  }

  private writeRaw(chunk: string): void {
    if (this.closed || this.params.res.writableEnded) return;
    this.params.res.write(chunk);
    this.params.res.flush?.();
  }

  private sleep(ms: number): Promise<void> {
    return new Promise<void>(resolve => {
      const timer = setTimeout(() => {
        this.wake = null;
        resolve();
      }, ms);
      timer.unref();
      this.wake = () => {
        clearTimeout(timer);
        this.wake = null;
        resolve();
      };
    });
  }

  private wakeUp(): void {
    this.wake?.();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.wakeUp();
    if (!this.params.res.writableEnded) this.params.res.end();
  }
}
