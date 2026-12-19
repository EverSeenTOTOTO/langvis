import { Inject, Optional } from '@nestjs/common';
import { OBSERVABILITY_PORT } from '@/server/modules/observability/observability.di-tokens';
import {
  nullObservability,
  type ObservabilityPort,
} from '@/server/modules/observability/domain/port/observability.port';
import type { Conversation } from '@/shared/types/entities';
import type { ConversationSource } from '@/shared/types/observability';
import type { Job, JobPayload, JobTerminalStatus } from '@/shared/types/job';
import type { StreamFrame } from '@/shared/types/events';
import type {
  ActiveJobView,
  ConversationServicePort,
  FinalizeTurnParams,
  StartTurnParams,
  StartTurnResult,
} from '../../contracts';
import {
  contextUsage,
  projectBubbles,
  type Bubble,
} from '@/server/shared/context';
import { signals } from '@/server/shared/signal';
import { generateId } from '@/shared/utils';
import { TraceContext } from '@/server/utils/trace-context';
import { expandMentions } from './file-mention';
import { ChatService } from './chat.service';
import {
  CONVERSATION_REPOSITORY,
  CONVERSATION_EVENT_REPOSITORY,
  JOB_REPOSITORY,
} from '../../conversation.di-tokens';
import type { ConversationRepositoryPort } from '../../domain/port/conversation.repository.port';
import type { ConversationEventRepositoryPort } from '../../domain/port/conversation-event.repository.port';
import type { JobRepositoryPort } from '../../domain/port/job.repository.port';
import type { WorkspacePort } from '@/server/infrastructure/workspace/workspace.port';
import { WORKSPACE_PORT } from '@/server/infrastructure/workspace/workspace.port';
import {
  TRANSACTION_PORT,
  type TransactionPort,
} from '@/server/infrastructure/database/transaction.port';
import type { ModelRegistryPort } from '@/server/infrastructure/model-registry/model-registry.port';
import { MODEL_REGISTRY_PORT } from '@/server/infrastructure/model-registry/model-registry.port';
import {
  ConversationNotFoundError,
  DuplicateRunError,
  MessageNotFoundError,
  RunInFlightError,
  TurnNotRetryableError,
} from '../../domain/errors';

const UNIQUE_VIOLATION = '23505';

const MESSAGE_TAG_RE = /<message>([\s\S]*?)<\/message>/;
const ENTITIES: Record<string, string> = {
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
  '&amp;': '&',
};

/** 终稿信封(response_user <message> 体)解包为纯文本气泡;非终稿信封原样透出。 */
function unwrapFinal(content: string): string {
  const m = content.match(MESSAGE_TAG_RE);
  if (!m) return content;
  return m[1]!.replace(/&(?:lt|gt|quot|apos|amp);/g, e => ENTITIES[e] ?? e);
}

const isUniqueViolation = (err: unknown): boolean => {
  const e = err as { code?: string; driverError?: { code?: string } };
  return (
    e?.code === UNIQUE_VIOLATION || e?.driverError?.code === UNIQUE_VIOLATION
  );
};

// 会话应用服务:CRUD、快照、turn 的建立/重试/取消、终态事务与 turn-end 维护。
// 作业的"执行"归 job 模块;这里只管会话的事实——事件日志与作业记录。
export class ConversationService implements ConversationServicePort {
  constructor(
    @Inject(CONVERSATION_REPOSITORY)
    private readonly convRepo: ConversationRepositoryPort,
    @Inject(CONVERSATION_EVENT_REPOSITORY)
    private readonly eventRepo: ConversationEventRepositoryPort,
    @Inject(JOB_REPOSITORY)
    private readonly jobRepo: JobRepositoryPort,
    @Inject(WORKSPACE_PORT)
    private readonly workspaceService: WorkspacePort,
    @Inject(ChatService)
    private readonly chatService: ChatService,
    @Inject(TRANSACTION_PORT)
    private readonly tx: TransactionPort,
    @Inject(MODEL_REGISTRY_PORT)
    private readonly modelRegistry: ModelRegistryPort,
    @Optional()
    @Inject(OBSERVABILITY_PORT)
    private readonly observability: ObservabilityPort = nullObservability,
  ) {}

  // ─── 会话 CRUD ───

  /** 会话创建统一入口:workspacePath 未传时由 WorkspaceService 生成临时路径。 */
  async create(params: {
    name: string;
    userId: string;
    config?: Record<string, any> | null;
    workspacePath?: string | null;
    /** 会话来源缺省按目录推断：客户端传了目录是 CLI，系统生成的是网页端；邮件归档显式传 email。 */
    source?: ConversationSource;
  }): Promise<Conversation> {
    const workspacePath =
      params.workspacePath ?? this.workspaceService.generateEphemeralPath();
    return this.convRepo.create(
      params.name,
      params.userId,
      params.config,
      workspacePath,
      params.source ?? (params.workspacePath ? 'cli' : 'web'),
    );
  }

  requireConversation(
    conversationId: string,
    userId: string,
  ): Promise<Conversation> {
    return this.chatService.requireConversation(conversationId, userId);
  }

  async ownsJob(jobId: string, userId: string): Promise<boolean> {
    const job = await this.jobRepo.findById(jobId);
    return job
      ? (await this.convRepo.findById(job.conversationId, userId)) !== null
      : false;
  }

  async update(params: {
    conversationId: string;
    userId: string;
    name: string;
    config?: Record<string, any> | null;
  }): Promise<Conversation> {
    const { conversationId, userId, name, config } = params;
    if (TraceContext.get()) TraceContext.update({ conversationId });
    const existing = await this.convRepo.findById(conversationId, userId);
    if (!existing) throw new ConversationNotFoundError(conversationId);

    const updated = await this.convRepo.update(
      conversationId,
      name,
      userId,
      config ?? undefined,
    );
    if (!updated) throw new ConversationNotFoundError(conversationId);
    return updated;
  }

  /** /resume:按 workspace path 列出该用户在该目录下的会话(新到旧)+ user_input 统计。 */
  async listByWorkspace(
    workspacePath: string,
    userId: string,
  ): Promise<WorkspaceConversationView[]> {
    const conversations = await this.convRepo.findByWorkspacePath(
      workspacePath,
      userId,
    );
    const stats = await this.eventRepo.statsForConversations(
      conversations.map(c => c.id),
    );
    return conversations.map(c => ({
      ...c,
      messageCount: stats.get(c.id)?.count ?? 0,
      lastUserMessage: stats.get(c.id)?.lastUserMessage ?? null,
    }));
  }

  /** 消息快照 = 最近 50 轮的历史 + 排队中的轮次(作业表);在途 turn 只出 user 气泡,assistant 侧走流。只对会话本人开放。 */
  async getMessages(conversationId: string, userId: string): Promise<Bubble[]> {
    await this.requireConversation(conversationId, userId);
    const [events, active] = await Promise.all([
      this.eventRepo.findRecentByConversation(conversationId),
      this.jobRepo.findActiveByConversation(conversationId),
    ]);
    return [
      ...projectBubbles(events, { unwrap: unwrapFinal }),
      ...active
        .filter(job => job.status === 'pending')
        .map(job => ({
          id: job.turnId,
          role: 'user' as const,
          content: job.payload?.content ?? '',
          createdAt: job.createdAt,
          status: job.status,
        })),
    ];
  }

  /** 截断到某 turn 之前:与 turn 建立串行化(同一 advisory lock),有 running 作业则拒绝。 */
  async rewind(params: {
    conversationId: string;
    userId: string;
    turnId: string;
  }): Promise<{ deleted: number }> {
    await this.requireConversation(params.conversationId, params.userId);
    const deleted = await this.tx.transaction(async () => {
      await this.eventRepo.acquireConversationLock(params.conversationId);
      const active = await this.jobRepo.findActiveByConversation(
        params.conversationId,
      );
      if (active.some(j => j.status === 'running')) {
        throw new RunInFlightError(params.conversationId);
      }
      const events = await this.eventRepo.findByConversationId(
        params.conversationId,
      );
      const anchor = events.find(
        e => e.id === params.turnId && e.type === 'user_input',
      );
      if (!anchor) throw new MessageNotFoundError(params.turnId);
      // 该 turn 及其后的事件一并删除;其作业行与尚未开始的排队作业同步清掉。
      const removedTurnIds = events
        .filter(e => e.type === 'user_input' && e.seq >= anchor.seq)
        .map(e => e.id);
      // 被删作业拉起的运行记录（含子运行）一并删掉；没跑过的排队作业没有记录。
      const removedJobs = (
        await Promise.all(removedTurnIds.map(id => this.jobRepo.findByTurn(id)))
      ).flat();
      await this.jobRepo.deleteForRewind(params.conversationId, removedTurnIds);
      for (const job of removedJobs) {
        void this.observability.deleteByRootJob(job.id).catch(() => undefined);
      }
      return this.eventRepo.deleteFromSeq(params.conversationId, anchor.seq);
    });
    signals.emit('conversation.truncated', params.conversationId);
    return { deleted };
  }

  // ─── turn 与作业 ───

  /** 入队:补激活 → @file 展开 → 建 pending 作业(消息随作业排队,轮到它才入日志);幂等键命中返回既有作业。 */
  async startTurn(params: StartTurnParams): Promise<StartTurnResult> {
    const { conversationId, userId, userMessage, clientRequestId } = params;
    await this.requireConversation(conversationId, userId);

    if (clientRequestId) {
      const existing = await this.jobRepo.findByClientRequest(
        conversationId,
        clientRequestId,
      );
      if (existing) {
        return { turnId: existing.turnId, jobId: existing.id, deduped: true };
      }
    }

    const workDir = await this.chatService.resolveWorkDir(
      conversationId,
      userId,
    );
    const files = await expandMentions(
      userMessage.content,
      workDir,
      this.workspaceService,
    );

    const job = this.newJob(conversationId, generateId('evt'), 1, {
      clientRequestId: clientRequestId ?? null,
      payload: {
        content: userMessage.content,
        attachments: userMessage.attachments ?? null,
        files,
      },
    });
    try {
      await this.jobRepo.insert(job);
    } catch (err) {
      // 并发的同键请求撞唯一索引:返回先到者的作业。
      if (!isUniqueViolation(err)) throw err;
      const winner = clientRequestId
        ? await this.jobRepo.findByClientRequest(
            conversationId,
            clientRequestId,
          )
        : null;
      if (!winner) throw err;
      return { turnId: winner.turnId, jobId: winner.id, deduped: true };
    }

    signals.emit('jobs.pending', conversationId);
    return { turnId: job.turnId, jobId: job.id, deduped: false };
  }

  /** 认领:pending → running,并把排队的用户消息按 turnId 写入日志(同一事务)——轮到它才成为历史。 */
  async claimJob(
    target: Pick<Job, 'id' | 'conversationId'>,
    owner: string,
    leaseUntil: Date,
  ): Promise<Job | null> {
    return this.tx.transaction(async () => {
      // 与 rewind 同一把会话锁、同一加锁顺序(会话锁 → 作业行),免得与截断互锁。
      await this.eventRepo.acquireConversationLock(target.conversationId);
      const job = await this.jobRepo.claim(target.id, owner, leaseUntil);
      if (!job?.payload) return job ?? null;
      await this.eventRepo.append(job.conversationId, [
        { id: job.turnId, type: 'user_input', payload: job.payload },
      ]);
      return job;
    });
  }

  /** 重试:同 turn 的新 attempt——仅最新轮次且会话无活跃作业(新 attempt 只能追加在日志末尾)。 */
  async retry(
    conversationId: string,
    userId: string,
    turnId: string,
  ): Promise<Job> {
    await this.requireConversation(conversationId, userId);
    const job = await this.tx.transaction(async () => {
      // 与认领、截断同一把会话锁:检查与插入之间不留窗口,并发双击在这里串行化。
      await this.eventRepo.acquireConversationLock(conversationId);
      const events = await this.eventRepo.findByConversationId(conversationId);
      if (!events.some(e => e.id === turnId && e.type === 'user_input')) {
        throw new MessageNotFoundError(turnId);
      }
      if (events.findLast(e => e.type === 'user_input')?.id !== turnId) {
        throw new TurnNotRetryableError(turnId);
      }
      if (
        (await this.jobRepo.findActiveByConversation(conversationId)).length > 0
      ) {
        throw new RunInFlightError(conversationId);
      }
      const jobs = await this.jobRepo.findByTurn(turnId);
      if (jobs.some(j => j.status === 'pending' || j.status === 'running')) {
        throw new DuplicateRunError(turnId);
      }
      const next = this.newJob(
        conversationId,
        turnId,
        (jobs[jobs.length - 1]?.attempt ?? 0) + 1,
        { clientRequestId: null, payload: null },
      );
      try {
        await this.jobRepo.insert(next);
      } catch (err) {
        // 库层兜底:同 turn 已有活跃作业时撞 idx_jobs_one_active_per_turn
        if (isUniqueViolation(err)) throw new DuplicateRunError(turnId);
        throw err;
      }
      return next;
    });
    signals.emit('jobs.pending', conversationId);
    return job;
  }

  async cancelActive(
    conversationId: string,
    reason: string,
  ): Promise<{ cancelled: Job[]; running: Job[] }> {
    // 排队中的作业从未入日志:直接终态即可,快照里随之消失。
    return this.jobRepo.requestCancel(conversationId, reason);
  }

  async activeJob(conversationId: string): Promise<ActiveJobView | null> {
    const job = (
      await this.jobRepo.findActiveByConversation(conversationId)
    )[0];
    return job
      ? {
          jobId: job.id,
          turnId: job.turnId,
          status: job.status,
          attempt: job.attempt,
          owner: job.owner,
        }
      : null;
  }

  async finalizeTurn(params: FinalizeTurnParams): Promise<boolean> {
    return this.tx.transaction(async () => {
      const { job, status, partial } = params;
      // 先取会话锁再动作业行:与认领、截断同一锁序(会话锁 → 作业行)。
      // 反过来(先锁行、再在 append 里取会话锁)会和并发的认领 + 取消围成死锁环,受害者若是这里,turn_ended 就不落日志。
      await this.eventRepo.acquireConversationLock(job.conversationId);
      const ok = await this.jobRepo.finish(job.id, status, {
        reason: params.reason,
        errorCode: params.errorCode,
        ttftMs: params.ttftMs,
        upstreamResponseId: params.upstreamResponseId,
      });
      if (!ok) return false;
      await this.appendTerminalEvents(job, status, params.reason, partial);
      return true;
    });
  }

  async recordTerminal(job: Job, partial?: string): Promise<void> {
    await this.appendTerminalEvents(
      job,
      job.status as JobTerminalStatus,
      job.reason ?? undefined,
      partial,
    );
  }

  // ─── 用量 ───

  async usageFrame(conversationId: string): Promise<StreamFrame | null> {
    const runtimeConfig =
      await this.chatService.resolveConversationConfig(conversationId);
    if (!runtimeConfig) return null;
    const total = this.modelRegistry.resolveContextSize(runtimeConfig);
    if (!total) return null;
    const events = await this.eventRepo.findByConversationId(conversationId);
    const { used } = contextUsage(events, total);
    // 本轮用量与运行记录同源：取记录里的数，终端不再自己估算。
    const runUsage = await this.observability.runUsageFor(conversationId);
    return {
      type: 'conversation_usage',
      used,
      total,
      ...(runUsage && { runUsage }),
    };
  }

  resolveRuntimeConfig(conversationId: string) {
    return this.chatService.resolveConversationConfig(conversationId);
  }

  resolveWorkspace(conversationId: string): Promise<string> {
    return this.chatService.resolveConversationWorkspace(conversationId);
  }

  sessionContext(conversationId: string): Promise<string | null> {
    return this.chatService.sessionContext(conversationId);
  }

  private newJob(
    conversationId: string,
    turnId: string,
    attempt: number,
    extra: { clientRequestId: string | null; payload: JobPayload | null },
  ): Job {
    return {
      id: generateId('job'),
      conversationId,
      turnId,
      payload: extra.payload,
      attempt,
      status: 'pending',
      reason: null,
      owner: null,
      leaseExpiresAt: null,
      cancelRequested: false,
      clientRequestId: extra.clientRequestId,
      ttftMs: null,
      // 创建它的请求的追踪标识——作业行带过去，另一实例认领后链路才接得上
      traceId: TraceContext.get()?.traceId ?? null,
      upstreamResponseId: null,
      errorCode: null,
      createdAt: new Date(),
      startedAt: null,
      finishedAt: null,
    };
  }

  private turnEndedEvent(
    job: Job,
    status: JobTerminalStatus,
    reason: string | undefined,
  ) {
    return {
      type: 'turn_ended' as const,
      runId: job.id,
      payload: {
        status,
        attempt: job.attempt,
        jobId: job.id,
        reason,
      },
    };
  }

  private appendTerminalEvents(
    job: Job,
    status: JobTerminalStatus,
    reason: string | undefined,
    partial: string | undefined,
  ): Promise<unknown> {
    return this.eventRepo.append(job.conversationId, [
      ...(partial?.trim()
        ? [
            {
              type: 'assistant_partial' as const,
              runId: job.id,
              payload: { content: partial },
            },
          ]
        : []),
      this.turnEndedEvent(job, status, reason),
    ]);
  }
}

export interface WorkspaceConversationView extends Conversation {
  messageCount: number;
  lastUserMessage: string | null;
}
