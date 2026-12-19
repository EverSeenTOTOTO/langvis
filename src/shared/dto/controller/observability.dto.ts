import { BaseDto, dto } from '../base';

// 可观测性读接口的查询参数（接口契约见 docs/specs/observability/tech.api.md）——全部可选，窗口有缺省。

const timeField = { type: 'string', nullable: true } as const;

export type RunStatusFilter =
  | 'running'
  | 'completed'
  | 'guard_answered'
  | 'cancelled'
  | 'failed'
  | 'interrupted';
export type SourceFilter = 'cli' | 'web' | 'email';
export type WorkdirFilter = 'repo' | 'archive' | 'temp' | 'other';
export type MetricName =
  | 'stepPhases'
  | 'toolFailures'
  | 'parseFailures'
  | 'guardAnswers'
  | 'usage'
  | 'queueWait'
  | 'outcomes';

export interface ListRunsQuery {
  conversationId?: string | null;
  turnId?: string | null;
  traceId?: string | null;
  rootJobId?: string | null;
  status?: RunStatusFilter;
  modelId?: string | null;
  source?: SourceFilter;
  preset?: string | null;
  workdirType?: WorkdirFilter;
  serviceVersion?: string | null;
  endedAfter?: string | null;
  endedBefore?: string | null;
  page?: number | null;
  pageSize?: number | null;
}

@dto<ListRunsQuery>({
  type: 'object',
  properties: {
    conversationId: { type: 'string', maxLength: 16, nullable: true },
    turnId: { type: 'string', maxLength: 16, nullable: true },
    traceId: { type: 'string', maxLength: 64, nullable: true },
    rootJobId: { type: 'string', maxLength: 16, nullable: true },
    status: {
      type: 'string',
      enum: [
        'running',
        'completed',
        'guard_answered',
        'cancelled',
        'failed',
        'interrupted',
      ],
      nullable: true,
    },
    modelId: { type: 'string', maxLength: 128, nullable: true },
    source: { type: 'string', enum: ['cli', 'web', 'email'], nullable: true },
    preset: { type: 'string', maxLength: 64, nullable: true },
    workdirType: {
      type: 'string',
      enum: ['repo', 'archive', 'temp', 'other'],
      nullable: true,
    },
    serviceVersion: { type: 'string', maxLength: 64, nullable: true },
    endedAfter: timeField,
    endedBefore: timeField,
    page: { type: 'integer', minimum: 1, nullable: true },
    pageSize: { type: 'integer', minimum: 1, maximum: 100, nullable: true },
  },
  additionalProperties: false,
})
export class ListRunsQueryDto extends BaseDto implements ListRunsQuery {}

export interface ListTracesQuery {
  turnId?: string | null;
  conversationId?: string | null;
  traceId?: string | null;
  from?: string | null;
  to?: string | null;
  page?: number | null;
  pageSize?: number | null;
}

@dto<ListTracesQuery>({
  type: 'object',
  properties: {
    turnId: { type: 'string', maxLength: 16, nullable: true },
    conversationId: { type: 'string', maxLength: 16, nullable: true },
    traceId: { type: 'string', maxLength: 64, nullable: true },
    from: timeField,
    to: timeField,
    page: { type: 'integer', minimum: 1, nullable: true },
    pageSize: { type: 'integer', minimum: 1, maximum: 100, nullable: true },
  },
  additionalProperties: false,
})
export class ListTracesQueryDto extends BaseDto implements ListTracesQuery {}

export interface LogsQuery {
  traceId: string;
  runId?: string | null;
  from?: string | null;
  to?: string | null;
  level?: 'error' | 'warn' | 'info' | 'debug';
  limit?: number | null;
  order?: 'asc' | 'desc';
}

@dto<LogsQuery>({
  type: 'object',
  properties: {
    traceId: { type: 'string', maxLength: 64 },
    runId: { type: 'string', maxLength: 16, nullable: true },
    from: timeField,
    to: timeField,
    level: {
      type: 'string',
      enum: ['error', 'warn', 'info', 'debug'],
      nullable: true,
    },
    limit: { type: 'integer', minimum: 1, maximum: 1000, nullable: true },
    order: { type: 'string', enum: ['asc', 'desc'], nullable: true },
  },
  required: ['traceId'],
  additionalProperties: false,
})
export class LogsQueryDto extends BaseDto implements LogsQuery {
  traceId!: string;
  runId?: string | null;
  from?: string | null;
  to?: string | null;
  level?: 'error' | 'warn' | 'info' | 'debug';
  limit?: number | null;
  order?: 'asc' | 'desc';
}

export interface StatsQuery {
  metric: MetricName;
  from?: string | null;
  to?: string | null;
  groupBy?: string | null;
  modelId?: string | null;
  preset?: string | null;
  source?: SourceFilter;
  workdirType?: WorkdirFilter;
  serviceVersion?: string | null;
  conversationId?: string | null;
  rootJobId?: string | null;
}

@dto<StatsQuery>({
  type: 'object',
  properties: {
    metric: {
      type: 'string',
      enum: [
        'stepPhases',
        'toolFailures',
        'parseFailures',
        'guardAnswers',
        'usage',
        'queueWait',
        'outcomes',
      ],
    },
    from: timeField,
    to: timeField,
    groupBy: { type: 'string', maxLength: 200, nullable: true },
    modelId: { type: 'string', maxLength: 128, nullable: true },
    preset: { type: 'string', maxLength: 64, nullable: true },
    source: { type: 'string', enum: ['cli', 'web', 'email'], nullable: true },
    workdirType: {
      type: 'string',
      enum: ['repo', 'archive', 'temp', 'other'],
      nullable: true,
    },
    serviceVersion: { type: 'string', maxLength: 64, nullable: true },
    conversationId: { type: 'string', maxLength: 16, nullable: true },
    rootJobId: { type: 'string', maxLength: 16, nullable: true },
  },
  required: ['metric'],
  additionalProperties: false,
})
export class StatsQueryDto extends BaseDto implements StatsQuery {
  metric!: MetricName;
  from?: string | null;
  to?: string | null;
  groupBy?: string | null;
  modelId?: string | null;
  preset?: string | null;
  source?: SourceFilter;
  workdirType?: WorkdirFilter;
  serviceVersion?: string | null;
  conversationId?: string | null;
  rootJobId?: string | null;
}
