import {
  Body,
  Controller,
  Get,
  Inject,
  Param,
  Post,
  Query,
  Req,
  Res,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import { DtoValidationPipe } from '@/server/pipes/dto-validation.pipe';
import {
  CancelChatRequestDto,
  StartChatRequestDto,
  type StartChatRequest,
} from '@/shared/dto/controller';
import { AUTH_PORT, type AuthPort } from '@/server/modules/user/user.di-tokens';
import {
  CONVERSATION_SERVICE,
  type ConversationServicePort,
  type JobRepositoryPort,
} from '@/server/modules/conversation/contracts';
import { JOB_REPOSITORY } from '@/server/modules/conversation/conversation.di-tokens';
import { JOB_CHANNELS } from './job.di-tokens';
import type { JobChannels } from './domain/port/job-channels.port';
import { JobScheduler } from './application/job-scheduler';
import { JobControl } from './application/job-control';
import { JobStreamer, type AttachParams } from './application/job-streamer';
import { TraceContext } from '@/server/utils/trace-context';

const requireUserId = (req: Request): string => {
  const userId = req.user?.id;
  if (!userId) throw new UnauthorizedException({ error: 'Unauthorized' });
  return userId;
};

// 作业脊柱的 HTTP 面:发消息(=建 turn+入队)、取消、重试、会话活跃作业查询、SSE 续传。
@Controller('chat')
export class JobController {
  constructor(
    @Inject(AUTH_PORT) private readonly auth: AuthPort,
    @Inject(CONVERSATION_SERVICE)
    private readonly conversation: ConversationServicePort,
    @Inject(JOB_REPOSITORY) private readonly jobRepo: JobRepositoryPort,
    @Inject(JOB_CHANNELS) private readonly channels: JobChannels,
    @Inject(JobScheduler) private readonly scheduler: JobScheduler,
    @Inject(JobControl) private readonly control: JobControl,
    @Inject(JobStreamer) private readonly streamer: JobStreamer,
  ) {}

  // 持久化后即返回(不等生成);幂等键命中返回既有作业。
  @Post('start/:conversationId')
  async start(
    @Param('conversationId') conversationId: string,
    @Body(new DtoValidationPipe(StartChatRequestDto)) dto: StartChatRequest,
    @Req() req: Request,
  ) {
    const userId = requireUserId(req);
    if (TraceContext.get()) TraceContext.update({ conversationId });
    const result = await this.conversation.startTurn({
      conversationId,
      userId,
      userMessage: {
        role: dto.role,
        content: dto.content,
        attachments: dto.attachments ?? null,
      },
      clientRequestId: dto.clientRequestId ?? undefined,
    });
    this.scheduler.kick();

    // 排在别的作业后面 → 通知观众"已排队"(自己是队首则马上开跑,无需提示)。
    if (!result.deduped) {
      const active =
        await this.jobRepo.findActiveByConversation(conversationId);
      if (active[0] && active[0].id !== result.jobId) {
        await this.channels.publishConversation(conversationId, {
          kind: 'queued',
          turnId: result.turnId,
          content: dto.content,
        });
      }
    }
    return {
      success: true,
      messageId: result.turnId,
      jobId: result.jobId,
      deduped: result.deduped,
    };
  }

  // 幂等:排队中的立即取消,运行中的通知持有者中止;没有活跃作业也返回成功。
  @Post('cancel/:conversationId')
  async cancel(
    @Param('conversationId') conversationId: string,
    @Body(new DtoValidationPipe(CancelChatRequestDto))
    dto: { reason?: string | null },
    @Req() req: Request,
  ) {
    const userId = requireUserId(req);
    await this.conversation.requireConversation(conversationId, userId);
    const reason = dto.reason || 'Cancelled by user';
    const { running } = await this.conversation.cancelActive(
      conversationId,
      reason,
    );
    for (const job of running) this.control.requestCancel(job, reason);
    return { success: true };
  }

  // 重试:对已终态的 turn 发起新 attempt。
  @Post('retry/:conversationId/:turnId')
  async retry(
    @Param('conversationId') conversationId: string,
    @Param('turnId') turnId: string,
    @Req() req: Request,
  ) {
    const userId = requireUserId(req);
    const job = await this.conversation.retry(conversationId, userId, turnId);
    this.scheduler.kick();
    return { success: true, jobId: job.id, attempt: job.attempt };
  }

  // 客户端启动时据此决定是否需要挂流(有活跃作业才挂)。
  @Get('session/:conversationId')
  async session(
    @Param('conversationId') conversationId: string,
    @Req() req: Request,
  ) {
    const userId = requireUserId(req);
    await this.conversation.requireConversation(conversationId, userId);
    return { job: await this.conversation.activeJob(conversationId) };
  }

  // SSE 续传:?sinceJob=&sinceSeq= 从游标之后补发(不丢不重);无游标/游标失效则回放或要求重拉快照。
  @Get('activate/:conversationId')
  async activate(
    @Param('conversationId') conversationId: string,
    @Query('sinceJob') sinceJob: string | undefined,
    @Query('sinceSeq') sinceSeq: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const userId = await this.auth
      .getUserId(req.headers.cookie ?? '')
      .catch(() => {
        throw new UnauthorizedException({ error: 'Unauthorized' });
      });
    await this.conversation.requireConversation(conversationId, userId);

    const params: AttachParams = { conversationId, req, res };
    if (
      sinceJob &&
      sinceSeq &&
      sinceJob.length <= 64 &&
      sinceSeq.length <= 64
    ) {
      params.since = { jobId: sinceJob, seq: sinceSeq };
    }
    this.streamer.attach(params);
  }
}
