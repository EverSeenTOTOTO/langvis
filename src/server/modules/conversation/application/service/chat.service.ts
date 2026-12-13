import type { Conversation } from '@/shared/types/entities';
import type { WorkspacePort } from '@/server/infrastructure/workspace/workspace.port';
import { WORKSPACE_PORT } from '@/server/infrastructure/workspace/workspace.port';
import {
  CONVERSATION_REPOSITORY,
  CONVERSATION_EVENT_REPOSITORY,
} from '../../conversation.di-tokens';
import type { ConversationRepositoryPort } from '../../domain/port/conversation.repository.port';
import type { ConversationEventRepositoryPort } from '../../domain/port/conversation-event.repository.port';
import {
  configSchema,
  type ConversationConfig,
} from '@/server/modules/conversation/contracts';
import { parse } from '@/server/utils/schemaValidator';
import { ConversationNotFoundError } from '../../domain/errors';
import { Inject } from '@nestjs/common';
import { promises as fs } from 'fs';

// 会话基础事实:激活、工作目录、归属校验、配置解析(turn/作业编排在 ConversationService)。
export class ChatService {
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

  /** 解析会话配置为 runtimeConfig（configSchema 全量 parse，边界处一次 as）。 */
  async resolveConversationConfig(
    conversationId: string,
  ): Promise<ConversationConfig | null> {
    const conv = await this.convRepo.findById(conversationId);
    if (!conv) return null;
    return parse(configSchema, conv.config) as ConversationConfig;
  }

  /** 会话级 workDir(无归属校验)——作业启动、截断等非用户请求路径用。 */
  async resolveConversationWorkspace(conversationId: string): Promise<string> {
    const conv = await this.convRepo.findById(conversationId);
    if (conv?.workspacePath) {
      await fs.mkdir(conv.workspacePath, { recursive: true });
      return conv.workspacePath;
    }
    return this.workspaceService.getWorkDir(conversationId);
  }
}
