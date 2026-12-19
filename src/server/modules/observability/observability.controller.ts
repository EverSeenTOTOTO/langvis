import {
  Controller,
  Get,
  Inject,
  Param,
  Query,
  Req,
  UnauthorizedException,
  NotFoundException,
} from '@nestjs/common';
import type { Request } from 'express';
import { DtoValidationPipe } from '@/server/pipes/dto-validation.pipe';
import {
  ListRunsQueryDto,
  ListTracesQueryDto,
  LogsQueryDto,
  StatsQueryDto,
} from '@/shared/dto/controller/observability.dto';
import { ObservabilityService } from './application/observability.service';

const requireUserId = (req: Request): string => {
  const userId = req.user?.id;
  if (!userId)
    throw new UnauthorizedException({
      error: 'Unauthorized',
      redirect: '/login',
      message: 'Authentication required',
    });
  return userId;
};

const page = (value: string | null | undefined) =>
  Math.max(1, Number(value) || 1);
const pageSize = (value: string | null | undefined) =>
  Math.min(100, Math.max(1, Number(value) || 50));

// 七个只读接口（契约：docs/specs/observability/tech.api.md）：记录、链路、日志条目、聚合、健康快照。
@Controller('observability')
export class ObservabilityController {
  constructor(
    @Inject(ObservabilityService)
    private readonly service: ObservabilityService,
  ) {}

  @Get('runs')
  async listRuns(
    @Query(new DtoValidationPipe(ListRunsQueryDto))
    query: Record<string, string | null>,
    @Req() req: Request,
  ) {
    return this.service.listRuns(
      requireUserId(req),
      query,
      page(query.page),
      pageSize(query.pageSize),
    );
  }

  @Get('runs/:runId')
  async getRun(@Param('runId') runId: string, @Req() req: Request) {
    const result = await this.service.getRun(requireUserId(req), runId);
    if (!result) throw new NotFoundException('Run not found');
    return result;
  }

  @Get('traces')
  async listTraces(
    @Query(new DtoValidationPipe(ListTracesQueryDto))
    query: Record<string, string | null>,
    @Req() req: Request,
  ) {
    return this.service.listTraces(
      requireUserId(req),
      query,
      page(query.page),
      pageSize(query.pageSize),
    );
  }

  @Get('traces/:traceId')
  async getTrace(@Param('traceId') traceId: string, @Req() req: Request) {
    const result = await this.service.getTrace(requireUserId(req), traceId);
    if (!result) throw new NotFoundException('Trace not found');
    return result;
  }

  @Get('logs')
  async logs(
    @Query(new DtoValidationPipe(LogsQueryDto)) query: Record<string, string>,
    @Req() req: Request,
  ) {
    return this.service.queryLogs(requireUserId(req), query);
  }

  @Get('stats')
  async stats(
    @Query(new DtoValidationPipe(StatsQueryDto))
    query: Record<string, string | null>,
    @Req() req: Request,
  ) {
    return this.service.stats(requireUserId(req), query);
  }

  @Get('health')
  async health(@Req() req: Request) {
    return this.service.health(requireUserId(req));
  }
}
