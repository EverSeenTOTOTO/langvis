import type { Conversation } from '@/shared/types/entities';
import type { RunStatus } from '@/shared/types/agent';
import type { ConversationEvent } from '@/shared/types/conversation-event';
import { Role } from '@/shared/types/entities';
import type { WorkspacePort } from '@/server/infrastructure/workspace/workspace.port';
import { WORKSPACE_PORT } from '@/server/infrastructure/workspace/workspace.port';
import {
  CONVERSATION_REPOSITORY,
  CONVERSATION_EVENT_REPOSITORY,
} from '../../conversation.di-tokens';
import type { ConversationRepositoryPort } from '../../domain/port/conversation.repository.port';
import type { ConversationEventRepositoryPort } from '../../domain/port/conversation-event.repository.port';
import { expandMentions } from './file-mention';
import {
  configSchema,
  type ConversationConfig,
} from '@/server/modules/conversation/contracts';
import { parse } from '@/server/utils/schemaValidator';
import { ConversationNotFoundError } from '../../domain/errors';
import { Inject } from '@nestjs/common';
import Logger from '@/server/utils/logger';
import { promises as fs } from 'fs';

export class ChatService {
  private readonly logger = Logger.child({ source: 'ChatService' });

  constructor(
    @Inject(CONVERSATION_EVENT_REPOSITORY)
    private eventRepo: ConversationEventRepositoryPort,
    @Inject(CONVERSATION_REPOSITORY)
    private convRepo: ConversationRepositoryPort,
    @Inject(WORKSPACE_PORT)
    private workspaceService: WorkspacePort,
  ) {}

  /** 激活:写 context 事件(session-context;system prompt 由 agent 读时派生,不持久化)。 */
  async activate(params: {
    conversationId: string;
    userId: string;
  }): Promise<void> {
    const existing = await this.eventRepo.findByConversationId(
      params.conversationId,
    );
    if (existing.some(e => e.type === 'context')) return;

    const workDir = await this.resolveWorkDir(
      params.conversationId,
      params.userId,
    );
    const environment =
      await this.workspaceService.environmentSnapshot(workDir);
    await this.eventRepo.append(params.conversationId, [
      {
        type: 'context',
        payload: {
          content: `<session-context>\nUser ID: ${params.userId}\n${environment}\n</session-context>`,
        },
      },
    ]);
  }

  /** workDir = conversation.workspacePath(CLI cwd / web 临时路径);null 老会话回退 /tmp 现算。 */
  // workspacePath 每会话不可变——进程内缓存命中零 DB 往返（远程隧道 RTT 可观）。老会话 null 走 legacy 不缓存。
  private readonly workDirCache = new Map<string, string>();

  async resolveWorkDir(
    conversationId: string,
    userId: string,
  ): Promise<string> {
    const cached = this.workDirCache.get(conversationId);
    if (cached) return cached;
    const conv = await this.convRepo.findById(conversationId, userId);
    if (conv?.workspacePath) {
      await fs.mkdir(conv.workspacePath, { recursive: true });
      this.workDirCache.set(conversationId, conv.workspacePath);
      return conv.workspacePath;
    }
    return this.workspaceService.getWorkDir(conversationId);
  }

  // 加载并校验会话归属:repo 按 (id, userId) 过滤,不存在/非本人统一 NotFound (不泄露存在性)。
  async requireConversation(
    conversationId: string,
    userId: string,
  ): Promise<Conversation> {
    const conversation = await this.convRepo.findById(conversationId, userId);
    if (!conversation) throw new ConversationNotFoundError(conversationId);
    return conversation;
  }

  // 开 turn 编排:校验归属 → @file 展开(持久化步,排队 turn 同样展开)→ 追加 user_input 事件。
  async startTurn(params: {
    conversationId: string;
    userId: string;
    userMessage: {
      role: Role;
      content: string;
      attachments?: unknown;
    };
  }): Promise<{
    turnId: string;
    turnEvent: ConversationEvent;
    userConfig: Record<string, unknown>;
    workDir: string;
  }> {
    const conversation = await this.requireConversation(
      params.conversationId,
      params.userId,
    );
    const workDir = await this.resolveWorkDir(
      params.conversationId,
      params.userId,
    );
    const files = await expandMentions(
      params.userMessage.content,
      workDir,
      this.workspaceService,
    );

    const [event] = await this.eventRepo.append(params.conversationId, [
      {
        type: 'user_input',
        payload: {
          content: params.userMessage.content,
          files,
        },
      },
    ]);

    return {
      turnId: event!.id,
      turnEvent: event,
      userConfig: conversation.config ?? {},
      workDir,
    };
  }

  getConversationEvents(conversationId: string): Promise<ConversationEvent[]> {
    return this.eventRepo.findByConversationId(conversationId);
  }

  /** 该会话的开口 run(run_started 无 run_ended)——孤儿对账用。 */
  async findOpenRuns(conversationId: string): Promise<string[]> {
    const all = await this.eventRepo.findOpenRuns();
    return all
      .filter(r => r.conversationId === conversationId)
      .map(r => r.runId);
  }

  /** 删除 seq ≥ 起点的全部事件(截断/rewind)。 */
  async deleteEventsFromSeq(
    conversationId: string,
    seq: number,
  ): Promise<number> {
    return this.eventRepo.deleteFromSeq(conversationId, seq);
  }

  /** 会话级 workDir(无归属校验)——queued turn 出队/截断等非用户请求路径用。 */
  async resolveConversationWorkspace(conversationId: string): Promise<string> {
    const conv = await this.convRepo.findById(conversationId);
    if (conv?.workspacePath) {
      await fs.mkdir(conv.workspacePath, { recursive: true });
      return conv.workspacePath;
    }
    return this.workspaceService.getWorkDir(conversationId);
  }

  /** 解析会话配置为 runtimeConfig（configSchema 全量 parse，边界处一次 as）。contextSize 按需派生。 */
  async resolveConversationConfig(
    conversationId: string,
  ): Promise<ConversationConfig | null> {
    const conv = await this.convRepo.findById(conversationId);
    if (!conv) return null;
    return parse(configSchema, conv.config) as ConversationConfig;
  }

  /** run 终态追加(幂等:部分唯一索引,重复追加吞错)。孤儿对账/取消收尾/boot 清扫共用。 */
  async appendRunEnded(
    conversationId: string,
    runId: string,
    status: RunStatus,
    reason: string,
  ): Promise<void> {
    try {
      await this.eventRepo.append(conversationId, [
        { type: 'run_ended', runId, payload: { status, reason } },
      ]);
    } catch (err) {
      this.logger.warn(`run_ended append skipped (likely duplicate)`, {
        conversationId,
        runId,
        err: (err as Error)?.message ?? err,
      });
    }
  }

  /** boot 清扫:开口 run(有 run_started 无 run_ended)统一驱至 failed。崩溃前的轮次已实时落日志。 */
  async markInterruptedRuns(reason: string): Promise<number> {
    const openRuns = await this.eventRepo.findOpenRuns();
    for (const run of openRuns)
      await this.appendRunEnded(
        run.conversationId,
        run.runId,
        'failed',
        reason,
      );
    return openRuns.length;
  }
}
