import { Request, Response, NextFunction } from 'express';
import { Inject, Injectable, NestMiddleware } from '@nestjs/common';
import { generateId } from '@/shared/utils';
import type { AuthPort } from '@/server/modules/user/domain/port/auth.port';
import { AUTH_PORT } from '@/server/modules/user/user.di-tokens';
import Logger from '../utils/logger';
import { isProd } from '../utils/env';
import { TraceContext, type TraceStore } from '@/server/utils/trace-context';
import { signals } from '@/server/shared/signal';

// prod 落日志的 header 白名单；凭据任何环境都不落——日志文件经读接口对 agent 可见，dev 调试也不该把令牌写进去。
const SAFE_HEADERS = ['user-agent', 'content-type', 'accept', 'x-request-id'];
// dev 留全量，但名字像凭据的一律剔除（cookie / authorization / x-api-key / proxy-authorization / 自定义 token）。
const NEVER_LOGGED =
  /cookie|authoriz|token|secret|api[-_]?key|session|credential/i;

// 客户端 IP（直连无代理场景）；剥掉 IPv6 映射前缀，供访问日志与 fail2ban 消费。
const clientIp = (req: Request) => req.ip?.replace('::ffff:', '');

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      id?: string;
      log: typeof Logger;
    }
  }
}

/** 追踪标识：沿用入站的 x-request-id，没有就生成；响应头原样带回（header 名沿用，CLI 兼容）。 */
const traceIdOf = (req: Request): string => {
  const existing = req.id ?? req.headers['x-request-id'];
  return existing ? (existing as string) : generateId('req');
};

// 请求上下文装配：req.id / req.log / X-Request-Id 头（API 与 SSR 共用）。
// 要在 TraceContext 之内调用：这里为日志查的那次会话才能进每请求记忆化，后面的 AuthGuard 不必再查一次库。
async function applyRequestContext(
  req: Request,
  res: Response,
  authService: AuthPort,
): Promise<void> {
  // 只算一次：run() 已经定下追踪标识，这里沿用——再算一次会生成另一个 id，日志与响应头就对不上。
  const traceId = req.id ?? traceIdOf(req);
  req.id = traceId;

  const loggerMeta: Record<string, string> = { traceId };
  const sessionId = await authService
    .getSessionId(req.headers.cookie ?? '')
    .catch(() => null);
  if (sessionId) {
    loggerMeta.sessionId = sessionId;
  }
  req.log = Logger.child(loggerMeta);
  res.setHeader('X-Request-Id', traceId);
}

/** SSR 侧请求上下文中间件（post-init 路由不经 Nest middleware，单独套用）。 */
export const ssrRequestContext =
  (authService: AuthPort) =>
  async (req: Request, res: Response, next: NextFunction) => {
    req.id = traceIdOf(req);
    await TraceContext.run({ traceId: req.id }, async () => {
      await applyRequestContext(req, res, authService);
      next();
    });
  };

/** 请求结束发一条链路事实（signals 'http.response'）：访问计数与 request_traces 都消费它。 */
/** store 在请求开始时捕获引用——close 在请求上下文之外触发，但 update() 改的是同一个对象。 */
function requestTrace(req: Request, res: Response): void {
  const store: TraceStore | undefined = TraceContext.get();
  const startedAt = Date.now();
  res.on('close', () => {
    const contentType = res.getHeader('content-type');
    const route = req.route?.path
      ? `${req.baseUrl ?? ''}${req.route.path}`
      : (req.originalUrl ?? '').split('?')[0];
    signals.emit('http.response', {
      traceId: req.id ?? store?.traceId ?? '',
      userId: store?.userId ?? null,
      method: req.method,
      route,
      path: req.originalUrl ?? '',
      mode:
        typeof contentType === 'string' &&
        contentType.startsWith('text/event-stream')
          ? 'sse'
          : 'http',
      statusCode: res.statusCode ?? null,
      startedAt: new Date(startedAt),
      durationMs: Date.now() - startedAt,
      conversationId: store?.conversationId ?? null,
      turnId: store?.turnId ?? null,
      jobId: store?.jobId ?? null,
      userAgent: (req.headers['user-agent'] as string | undefined) ?? null,
      error: (res.locals?.error as string | undefined) ?? null,
    });
  });
}

/** 访问日志里的请求头：prod 只留白名单，dev 留全量但剔除像凭据的——两边都不带凭据。 */
function loggedHeaders(req: Request): Record<string, unknown> {
  const keys = isProd
    ? SAFE_HEADERS.filter(k => req.headers[k] != null)
    : Object.keys(req.headers).filter(k => !NEVER_LOGGED.test(k));
  return Object.fromEntries(keys.map(k => [k, req.headers[k]]));
}

/** /api 访问日志：进出各一条（prod header 白名单，不落凭据）。 */
function accessLog(req: Request, res: Response, next: NextFunction): void {
  const headers = loggedHeaders(req);

  req.log.info(`-> ${req.method} ${req.originalUrl}`, {
    type: '->',
    method: req.method,
    url: req.originalUrl,
    ip: clientIp(req),
    headers,
  });

  res.on('finish', () => {
    req.log.info(`<- ${res.statusCode} ${req.method} ${req.originalUrl}`, {
      type: '<-',
      method: req.method,
      url: req.originalUrl,
      ip: clientIp(req),
      statusCode: res.statusCode,
      statusMessage: res.statusMessage,
    });
  });

  requestTrace(req, res);
  next();
}

/** Nest 全局中间件：请求上下文 + 访问日志（覆盖全部 /api 路由，含 auth 透传）。 */
@Injectable()
export class RequestIdMiddleware implements NestMiddleware {
  constructor(@Inject(AUTH_PORT) private readonly authService: AuthPort) {}

  async use(req: Request, res: Response, next: NextFunction): Promise<void> {
    req.id = traceIdOf(req);
    await TraceContext.run({ traceId: req.id }, async () => {
      await applyRequestContext(req, res, this.authService);
      accessLog(req, res, next);
    });
  }
}
