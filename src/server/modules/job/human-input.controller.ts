import {
  Body,
  Controller,
  Get,
  HttpException,
  Inject,
  Param,
  Post,
} from '@nestjs/common';
import { DtoValidationPipe } from '@/server/pipes/dto-validation.pipe';
import { SubmitHumanInputRequestDto } from '@/shared/dto/controller';
import { JobControl } from './application/job-control';

// HITL:以 jobId 寻址等待输入的作业;提交/查询经控制面路由到持有该作业的实例。
@Controller('human-input')
export class HumanInputController {
  constructor(@Inject(JobControl) private readonly control: JobControl) {}

  @Post(':runId')
  async submitInput(
    @Param('runId') runId: string,
    @Body(new DtoValidationPipe(SubmitHumanInputRequestDto))
    dto: { data?: Record<string, unknown>; action?: 'submit' | 'cancel' },
  ) {
    const result = await this.control.submitInput(
      runId,
      dto.data ?? {},
      dto.action === 'cancel' ? 'cancel' : 'submit',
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
  async getStatus(@Param('runId') runId: string) {
    const status = await this.control.inputStatus(runId);
    if (!status) return { exists: false };
    return status;
  }
}
