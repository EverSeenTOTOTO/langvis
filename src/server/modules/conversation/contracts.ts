// 会话 BC 公共面:配置 schema + 跨 BC 的会话操作端口(作业脊柱经 CONVERSATION_SERVICE 消费)。
export { configSchema } from './domain/config';

import type { Conversation, MessageAttachment } from '@/shared/types/entities';
import { Role } from '@/shared/types/entities';
import type { StreamFrame } from '@/shared/types/events';
import type { Job, JobStatus, JobTerminalStatus } from '@/shared/types/job';
import type { ConversationConfig } from '@/server/modules/conversation/domain/config';

export const CONVERSATION_SERVICE = Symbol('CONVERSATION_SERVICE');

export interface StartTurnParams {
  conversationId: string;
  userId: string;
  userMessage: {
    role: Role;
    content: string;
    attachments?: MessageAttachment[] | null;
  };
  /** 客户端幂等键:同会话同键只生成一次。 */
  clientRequestId?: string;
}

export interface StartTurnResult {
  /** turn 锚 = user_input 事件 id(排队期间该事件尚未入日志,认领时按此 id 落)。 */
  turnId: string;
  jobId: string;
  /** 命中幂等键,返回既有作业(未新建)。 */
  deduped: boolean;
}

export interface ActiveJobView {
  jobId: string;
  turnId: string;
  status: JobStatus;
  attempt: number;
  /** 持有实例(仅 running 期间有意义)。 */
  owner: string | null;
}

export interface FinalizeTurnParams {
  job: Job;
  status: JobTerminalStatus;
  reason?: string;
  errorCode?: string;
  ttftMs?: number;
  tokens?: Record<string, number> | null;
  upstreamResponseId?: string | null;
  /** 在途轮次的半截文本(非 completed 时保留作历史与中断标记)。 */
  partial?: string;
}

// 作业脊柱对会话的全部依赖面:turn 的建立/重试/取消、终态事务、turn-end 维护、种子所需的配置与目录。
export interface ConversationServicePort {
  create(params: {
    name: string;
    userId: string;
    config?: Record<string, any> | null;
    groupId?: string | null;
    groupName?: string;
    workspacePath?: string | null;
  }): Promise<Conversation>;

  /** 归属校验:不存在/非本人统一 NotFound。 */
  requireConversation(
    conversationId: string,
    userId: string,
  ): Promise<Conversation>;

  /** 作业归属校验:作业的归属跟着会话走;作业不存在或会话非本人 → false。 */
  ownsJob(jobId: string, userId: string): Promise<boolean>;

  /** 入队:建一条 pending 作业(消息随作业排队)。幂等键命中返回既有作业。 */
  startTurn(params: StartTurnParams): Promise<StartTurnResult>;

  /** 认领:pending → running 并把排队的用户消息写入日志(同事务,轮到它才成为历史);失败 → null。 */
  claimJob(
    job: Pick<Job, 'id' | 'conversationId'>,
    owner: string,
    leaseUntil: Date,
  ): Promise<Job | null>;

  retry(conversationId: string, userId: string, turnId: string): Promise<Job>;

  /** 取消会话全部活跃作业:排队中的直接终态(从未入日志,快照里随之消失),运行中的仅置标记由控制面通知。 */
  cancelActive(
    conversationId: string,
    reason: string,
  ): Promise<{ cancelled: Job[]; running: Job[] }>;

  /** 该会话最早的活跃作业(pending|running);无 → null。 */
  activeJob(conversationId: string): Promise<ActiveJobView | null>;

  /** 终态事务:作业状态迁移 + (半截) + turn_ended 同事务落库。守卫未过(已被收敛/取消)→ false。 */
  finalizeTurn(params: FinalizeTurnParams): Promise<boolean>;

  /** 作业状态已由仓储收敛(看门狗回收租约)——只补事件日志。 */
  recordTerminal(job: Job, partial?: string): Promise<void>;

  /** 会话上下文用量帧(与模型视图同一把尺子)。 */
  usageFrame(conversationId: string): Promise<StreamFrame | null>;

  resolveRuntimeConfig(
    conversationId: string,
  ): Promise<ConversationConfig | null>;

  resolveWorkspace(conversationId: string): Promise<string>;

  /** 会话环境(<session-context>,垫在视图末尾、不落库);会话不存在 → null。 */
  sessionContext(conversationId: string): Promise<string | null>;
}

export type { JobRepositoryPort } from './domain/port/job.repository.port';
export type { ConversationConfig } from './domain/config';
export type {
  ConversationEventRepositoryPort,
  AppendEventInput,
} from './domain/port/conversation-event.repository.port';
