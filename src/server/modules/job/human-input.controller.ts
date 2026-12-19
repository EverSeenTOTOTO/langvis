import {
  Body,
  Controller,
  Get,
  HttpException,
  Inject,
  Param,
  Post,
  Query,
  Req,
  UnauthorizedException,
} from '@nestjs/common';
import type { Request } from 'express';
import { TraceContext } from '@/server/utils/trace-context';
import { DtoValidationPipe } from '@/server/pipes/dto-validation.pipe';
import { SubmitHumanInputRequestDto } from '@/shared/dto/controller';
import {
  CONVERSATION_SERVICE,
  type ConversationServicePort,
} from '@/server/modules/conversation/contracts';
import { JobControl } from './application/job-control';

const requireUserId = (req: Request): string => {
  const userId = req.user?.id;
  if (!userId) throw new UnauthorizedException({ error: 'Unauthorized' });
  return userId;
};

// 作业不在、不属于本人、无人应答，对外是同一个 404：不泄漏别人的作业是否存在。
const notFound = () =>
  new HttpException(
    { success: false, error: 'Request not found or expired' },
    404,
  );

// HITL:以 jobId 寻址等待输入的作业;提交/查询经控制面路由到持有该作业的实例。
// requestId 指向该作业里某个子 agent 上报的请求;不带就是作业自己的提问。
@Controller('human-input')
export class HumanInputController {
  constructor(
    @Inject(JobControl) private readonly control: JobControl,
    @Inject(CONVERSATION_SERVICE)
    private readonly conversation: ConversationServicePort,
  ) {}

  @Post(':runId')
  async submitInput(
    @Param('runId') runId: string,
    @Body(new DtoValidationPipe(SubmitHumanInputRequestDto))
    dto: {
      runId?: string;
      data?: Record<string, unknown>;
      action?: 'submit' | 'cancel';
      requestId?: string;
    },
    @Req() req: Request,
  ) {
    const userId = requireUserId(req);
    if (!(await this.conversation.ownsJob(runId, userId))) throw notFound();
    if (TraceContext.get()) TraceContext.update({ jobId: runId });
    const result = await this.control.submitInput(
      runId,
      dto.data ?? {},
      dto.action === 'cancel' ? 'cancel' : 'submit',
      dto.requestId,
    );
    if (result === 'not_found') throw notFound();
    if (result === 'already_submitted') {
      throw new HttpException(
        { success: false, error: 'Request already submitted' },
        400,
      );
    }
    return { success: true };
  }

  @Get(':runId')
  async getStatus(
    @Param('runId') runId: string,
    @Query('requestId') requestId: string | undefined,
    @Req() req: Request,
  ) {
    const userId = requireUserId(req);
    if (!(await this.conversation.ownsJob(runId, userId))) throw notFound();
    if (TraceContext.get()) TraceContext.update({ jobId: runId });
    const status = await this.control.inputStatus(runId, requestId);
    if (!status) return { exists: false };
    return status;
  }
}
