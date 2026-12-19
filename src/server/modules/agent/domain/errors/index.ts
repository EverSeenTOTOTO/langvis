import { ExceptionBase } from '@/server/shared/exceptions/exception.base';

export class RunAlreadyCompletedError extends ExceptionBase {
  readonly code = 'RUN_ALREADY_COMPLETED';
  constructor(runId: string) {
    super(`Run ${runId} is already completed`);
  }
}

export class RunNotStartedError extends ExceptionBase {
  readonly code = 'RUN_NOT_STARTED';
  constructor(runId: string) {
    super(`Run ${runId} has not started yet`);
  }
}

export class ToolNotFoundError extends ExceptionBase {
  readonly code = 'TOOL_NOT_FOUND';
  readonly statusCode = 404;
  constructor(toolName: string) {
    super(`Tool "${toolName}" is not registered`);
  }
}

export class ToolExecutionError extends ExceptionBase {
  readonly code = 'TOOL_EXECUTION_ERROR';
  readonly toolName: string;
  constructor(toolName: string, cause: Error) {
    super(`Tool "${toolName}" execution failed: ${cause.message}`);
    this.toolName = toolName;
  }
}

/** 工具参数不合 schema——运行记录据此区分「参数不合法」与「执行失败」（作业错误码仍归 internal）。 */
export class ToolInputError extends ExceptionBase {
  readonly code = 'TOOL_INPUT_ERROR';
  constructor(toolName: string, detail: string) {
    super(`Invalid input for tool "${toolName}": ${detail}`);
  }
}

/** 用户拒绝授权或审批超时——不是故障，运行记录记为「被拒」。 */
export class PermissionDeniedError extends ExceptionBase {
  readonly code = 'PERMISSION_DENIED';
  constructor(message: string) {
    super(message);
  }
}

export class AgentRunConcurrentModificationError extends ExceptionBase {
  readonly code = 'RUN_CONCURRENT_MODIFICATION';
  readonly statusCode = 409;
  constructor(runId: string) {
    super(`Run ${runId} was modified concurrently; retry from latest state`);
  }
}

export class ConfigValidationError extends ExceptionBase {
  readonly code = 'CONFIG_VALIDATION_ERROR';
  readonly statusCode = 400;
  constructor(details: string) {
    super(`Config validation failed: ${details}`);
  }
}
