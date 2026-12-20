import { isTest } from '@/shared/utils';
import chalk from 'chalk';
import { isEmpty, isObject } from 'lodash-es';
import winston from 'winston';
import 'winston-daily-rotate-file';
import { isProd } from './env';
import { TraceContext } from '@/server/utils/trace-context';

export type Logger = winston.Logger;

const { timestamp, printf } = winston.format;

const levelColors: Record<string, typeof chalk.red> = {
  error: chalk.red,
  warn: chalk.yellow,
  info: chalk.green,
  debug: chalk.blue,
};

const consoleFormat = printf(({ timestamp: time, level, ...meta }) => {
  const colorize = levelColors[level as string] || chalk.white;

  let result = `[${chalk.gray(time)}] [${colorize(level.toUpperCase())}]`;

  if (!meta || Object.keys(meta).length === 0) {
    return result;
  }

  if (meta.source) {
    result += ` ${chalk.gray(chalk.bold(`[${meta.source}]`))}`;
    delete meta.source;
  }
  if (meta.traceId) {
    result += ` ${chalk.gray(`[tr: ${meta.traceId}]`)}`;
    delete meta.traceId;
  }
  if (meta.sessionId) {
    result += ` ${chalk.gray(`[sId: ${meta.sessionId}]`)}`;
    delete meta.sessionId;
  }
  if (meta.userId) {
    result += ` ${chalk.gray(`[uId: ${meta.userId}]`)}`;
    delete meta.userId;
  }
  if (meta.conversationId) {
    result += ` ${chalk.gray(`[convId: ${meta.conversationId}]`)}`;
    delete meta.conversationId;
  }
  if (meta.runId) {
    result += ` ${chalk.gray(`[runId: ${meta.runId}]`)}`;
    delete meta.runId;
  }
  if (meta.jobId) {
    result += ` ${chalk.gray(`[jobId: ${meta.jobId}]`)}`;
    delete meta.jobId;
  }

  if (isObject(meta.message)) {
    const extra = { ...(meta.message as Record<string, any>) };
    if (extra.type) {
      result += ` ${extra.type}`;
      delete extra.type;
    }
    if (extra.method) {
      result += ` ${chalk.bold(extra.method)}`;
      delete extra.method;
    }
    if (extra.url) {
      result += ` ${chalk.italic(extra.url)}`;
      delete extra.url;
    }
    delete meta.message;
    result += renderMeta({ ...meta, ...extra });
  } else if (typeof meta.message === 'string') {
    const message = meta.message;
    delete meta.message;
    result += ` ${message || ''}`;
    if (!isEmpty(meta)) {
      result += renderMeta(meta);
    }
  }

  return result;
});

/** 元数据一行 JSON；错误的堆栈另起行原样打印——塞进 JSON 里是没法读的一长串。 */
function renderMeta(meta: Record<string, any>): string {
  const error = meta.error;
  if (error && typeof error === 'object' && typeof error.stack === 'string') {
    const { stack, ...brief } = error;
    return ` ${chalk.cyan(JSON.stringify({ ...meta, error: brief }))}\n${chalk.gray(stack)}`;
  }
  return ` ${chalk.cyan(JSON.stringify(meta))}`;
}

/** 文件 transport：单行 JSON，全环境一致——日志条目查询按追踪标识扫这些文件；人读的彩色只在开发环境的控制台。 */
const jsonFormat = printf(info => {
  const { timestamp: ts, level, message, ...rest } = info;
  return JSON.stringify({ timestamp: ts, level, message, ...rest });
});

// 日志目录：默认 logs/（日志条目查询也按它扫文件）；LANGVIS_LOG_DIR 可指到别处——测试与部署都用它。
export const LOG_DIR = process.env.LANGVIS_LOG_DIR ?? 'logs';

// LOG_LEVEL 覆盖默认档（生产排障临时开 debug 不必改码；npm 级别词全收）
const logLevel =
  (process.env.LOG_LEVEL &&
  Object.hasOwn(winston.config.npm.levels, process.env.LOG_LEVEL)
    ? process.env.LOG_LEVEL
    : undefined) ?? (isProd ? 'info' : 'debug');

// 测试默认不落文件（控制台照旧，排障用）；指了日志目录就照常落——日志管道的端到端用例靠它。
const noFiles = isTest() && !process.env.LANGVIS_LOG_DIR;

const logger = winston.createLogger({
  level: logLevel,
  format: timestamp({
    format: 'YYYY-MM-DD HH:mm:ss',
  }),
  transports: noFiles
    ? [new winston.transports.Console({ silent: true })]
    : [
        new winston.transports.DailyRotateFile({
          filename: `${LOG_DIR}/langvis-%DATE%.log`,
          datePattern: 'YYYY-MM-DD-HH',
          zippedArchive: true,
          maxSize: '20m',
          maxFiles: '14d',
          format: jsonFormat,
        }),
        new winston.transports.DailyRotateFile({
          level: 'error',
          filename: `${LOG_DIR}/langvis-error-%DATE%.log`,
          datePattern: 'YYYY-MM-DD-HH',
          zippedArchive: true,
          maxSize: '20m',
          maxFiles: '14d',
          format: jsonFormat,
        }),
      ],
});

if (!isProd) {
  logger.add(
    new winston.transports.Console({
      level: 'debug',
      format: consoleFormat,
    }),
  );
}

// Safely serialize errors to avoid readonly property issues in Winston
const serializeError = (error: unknown): Record<string, any> => {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack,
      ...Object.getOwnPropertyNames(error).reduce(
        (acc, key) => {
          if (key !== 'name' && key !== 'message' && key !== 'stack') {
            try {
              acc[key] = (error as any)[key];
            } catch {
              // Ignore unreadable properties
            }
          }
          return acc;
        },
        {} as Record<string, any>,
      ),
    };
  }
  return error as Record<string, any>;
};

// Create a safe wrapper around Winston logger
const createSafeLogger = (winstonLogger: winston.Logger) => {
  const makeSafe = (value: any): any => {
    if (value instanceof Error) {
      return serializeError(value);
    }
    if (value && typeof value === 'object') {
      // Deep clone to ensure Winston can't modify readonly properties
      try {
        return JSON.parse(JSON.stringify(value));
      } catch {
        // Fallback for non-serializable objects
        return String(value);
      }
    }
    return value;
  };

  const safeLog = (level: string, message: any, ...meta: any[]) => {
    let safeMessage = makeSafe(message);
    let safeMeta = meta.map(makeSafe);

    // 归一化防日志 schema 噪音：Error 对象作消息会被逐字段摊平成
    // name/stack 等并列字段；数组会被摊平成 0/1/2... 下标字段。
    if (isObject(safeMessage) && 'stack' in safeMessage) {
      const {
        name,
        message: msg,
        ...rest
      } = safeMessage as Record<string, any>;
      safeMessage = msg ? `${name}: ${msg}` : String(name);
      safeMeta = [{ ...rest }, ...safeMeta];
    }
    safeMeta = safeMeta.map(m =>
      Array.isArray(m)
        ? m.every(x => typeof x === 'string')
          ? m.join(', ')
          : JSON.stringify(m)
        : m,
    );

    // 每条日志自动带关联标识：追踪标识、用户、会话、运行、作业——凭 traceId 能把一次请求的日志串起来。
    const trace = TraceContext.get();
    if (trace) {
      const traceMeta: Record<string, any> = {};
      if (trace.traceId) traceMeta.traceId = trace.traceId;
      if (trace.userId) traceMeta.userId = trace.userId;
      if (trace.runId) traceMeta.runId = trace.runId;
      if (trace.conversationId) traceMeta.conversationId = trace.conversationId;
      if (trace.jobId) traceMeta.jobId = trace.jobId;

      // Merge trace meta with first meta object if it exists
      if (safeMeta.length > 0 && typeof safeMeta[0] === 'object') {
        safeMeta[0] = { ...traceMeta, ...safeMeta[0] };
      } else {
        safeMeta.unshift(traceMeta);
      }
    }

    return (winstonLogger as any)[level](safeMessage, ...safeMeta);
  };

  return {
    error: (message: any, ...meta: any[]) => safeLog('error', message, ...meta),
    warn: (message: any, ...meta: any[]) => safeLog('warn', message, ...meta),
    info: (message: any, ...meta: any[]) => safeLog('info', message, ...meta),
    debug: (message: any, ...meta: any[]) => safeLog('debug', message, ...meta),
    child: (options: any) => createSafeLogger(winstonLogger.child(options)),
  };
};

export default createSafeLogger(logger);

// 原始 winston logger（未包装），仅用于需要 winston.Logger 类型签名的场景（如 LlmPort.chatContent）。
export const winstonLogger: Logger = logger;
