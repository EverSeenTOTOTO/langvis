import {
  Body,
  Controller,
  Get,
  HttpException,
  Inject,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import { DtoValidationPipe } from '@/server/pipes/dto-validation.pipe';
import { SubmitHumanInputRequestDto } from '@/shared/dto/controller';
import { JobControl } from './application/job-control';

// HITL:以 jobId 寻址等待输入的作业;提交/查询经控制面路由到持有该作业的实例。
// requestId 指向该作业里某个子 agent 上报的请求;不带就是作业自己的提问。
@Controller('human-input')
export class HumanInputController {
  constructor(@Inject(JobControl) private readonly control: JobControl) {}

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
  ) {
    const result = await this.control.submitInput(
      runId,
      dto.data ?? {},
      dto.action === 'cancel' ? 'cancel' : 'submit',
      dto.requestId,
    );
    if (result === 'not_found') {
      throw new HttpException(
        { success: false, error: 'Request not found or expired' },
        404,
      );
    }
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
    @Query('requestId') requestId?: string,
  ) {
    const status = await this.control.inputStatus(runId, requestId);
    if (!status) return { exists: false };
    return status;
  }
}
