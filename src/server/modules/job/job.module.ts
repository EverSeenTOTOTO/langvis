import {
  Inject,
  Module,
  OnApplicationBootstrap,
  OnApplicationShutdown,
} from '@nestjs/common';
import { AgentModule } from '@/server/modules/agent/agent.module';
import { ConversationModule } from '@/server/modules/conversation/conversation.module';
import {
  AGENT_ENGINE,
  type AgentEnginePort,
} from '@/server/modules/agent/agent.di-tokens';
import { JOB_CHANNELS, INSTANCE_ID, JOB_STREAM } from './job.di-tokens';
import type { JobChannels } from './domain/port/job-channels.port';
import { RedisJobChannels } from './infrastructure/job-channels.redis';
import { RedisJobStreamStore } from './infrastructure/job-stream.redis';
import { instanceId } from './application/instance-id';
import { JobRunner } from './application/job-runner';
import { JobScheduler } from './application/job-scheduler';
import { JobWatchdog } from './application/job-watchdog';
import { JobControl } from './application/job-control';
import { JobStreamer } from './application/job-streamer';
import { JobController } from './job.controller';
import { HumanInputController } from './human-input.controller';
import { signals } from '@/server/shared/signal';

const SHUTDOWN_GRACE_MS = 3_000;
/** 会话无作业多久后回收本实例上它的后台任务(进程内资源,不跨实例)。 */
const BACKGROUND_IDLE_MS = 10 * 60 * 1000;

// 作业脊柱:生成是持久作业,不依附 HTTP 连接。调度(认领)→ 运行(驱动引擎、写流与事实)→
// 看门狗(租约)→ 控制(取消/HITL 路由)→ 流端点(续传)。依赖方向:job → conversation, agent。
@Module({
  imports: [ConversationModule, AgentModule],
  controllers: [JobController, HumanInputController],
  providers: [
    { provide: INSTANCE_ID, useValue: instanceId },
    RedisJobStreamStore,
    { provide: JOB_STREAM, useExisting: RedisJobStreamStore },
    RedisJobChannels,
    { provide: JOB_CHANNELS, useExisting: RedisJobChannels },
    JobRunner,
    JobScheduler,
    JobWatchdog,
    JobControl,
    JobStreamer,
  ],
})
export class JobModule
  implements OnApplicationBootstrap, OnApplicationShutdown
{
  private readonly idleTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();
  private readonly unsubscribe: Array<() => void> = [];

  constructor(
    @Inject(JobScheduler) private readonly scheduler: JobScheduler,
    @Inject(JobWatchdog) private readonly watchdog: JobWatchdog,
    @Inject(JobRunner) private readonly runner: JobRunner,
    @Inject(AGENT_ENGINE) private readonly engine: AgentEnginePort,
    @Inject(JOB_CHANNELS) private readonly channels: JobChannels,
  ) {}

  onApplicationBootstrap(): void {
    this.scheduler.start();
    this.watchdog.start();

    // 后台 bash 任务是进程内资源:作业结束后空闲一段时间即回收;会话截断则立即回收并通知兄弟实例。
    this.runner.onJobStarted = conversationId => this.clearIdle(conversationId);
    this.runner.onJobEnded = conversationId => this.armIdle(conversationId);
    this.unsubscribe.push(
      signals.on('conversation.truncated', conversationId => {
        this.clearIdle(conversationId);
        this.engine.disposeConversationBackgroundTasks(conversationId);
        void this.channels.publishConversation(conversationId, {
          kind: 'cleanup_background',
        });
      }),
      this.channels.onAnyConversation((conversationId, notice) => {
        if (notice.kind === 'cleanup_background') {
          this.engine.disposeConversationBackgroundTasks(conversationId);
        }
      }),
    );
  }

  async onApplicationShutdown(): Promise<void> {
    for (const unsubscribe of this.unsubscribe) unsubscribe();
    for (const timer of this.idleTimers.values()) clearTimeout(timer);
    this.idleTimers.clear();
    await this.runner.shutdown('server shutting down', SHUTDOWN_GRACE_MS);
    this.engine.disposeAllBackgroundTasks();
  }

  private armIdle(conversationId: string): void {
    this.clearIdle(conversationId);
    const timer = setTimeout(() => {
      this.idleTimers.delete(conversationId);
      this.engine.disposeConversationBackgroundTasks(conversationId);
    }, BACKGROUND_IDLE_MS);
    timer.unref();
    this.idleTimers.set(conversationId, timer);
  }

  private clearIdle(conversationId: string): void {
    const timer = this.idleTimers.get(conversationId);
    if (timer) clearTimeout(timer);
    this.idleTimers.delete(conversationId);
  }
}
