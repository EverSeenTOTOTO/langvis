import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Request, Response, NextFunction } from 'express';

import { AuthService } from '@/server/modules/user/infrastructure/auth.service';
import { AuthGuard } from '@/server/guards/auth.guard';
import { RequestIdMiddleware } from '@/server/middleware/requestId';

const { logInfo } = vi.hoisted(() => ({ logInfo: vi.fn() }));

vi.mock('@/server/utils/logger', () => ({
  default: {
    child: () => ({ info: logInfo, warn: vi.fn(), error: vi.fn() }),
  },
}));

const makeAuthService = (): AuthService =>
  ({ getSessionId: vi.fn().mockResolvedValue(null) }) as unknown as AuthService;

/** 驱动 Nest 中间件一次（请求上下文 + 访问日志都包在 use 里）。每次重求值 isProd。 */
async function fire(
  headers: Record<string, string>,
): Promise<{ req: Request; res: Response }> {
  vi.resetModules();
  const { RequestIdMiddleware: Middleware } = await import(
    '@/server/middleware/requestId'
  );
  const req = {
    headers,
    method: 'GET',
    originalUrl: '/api/test',
  } as unknown as Request;
  const res = { setHeader: vi.fn(), on: vi.fn() } as unknown as Response;
  return new Promise(resolve => {
    new Middleware(makeAuthService()).use(req, res, (() =>
      resolve({ req, res })) as NextFunction);
  });
}

describe('RequestIdMiddleware（请求上下文 + -> 帧 headers 脱敏）', () => {
  beforeEach(() => vi.clearAllMocks());
  afterEach(() => vi.unstubAllEnvs());

  it('装配请求上下文：req.id/req.log/X-Request-Id 头，透传既有 x-request-id', async () => {
    const { req, res } = await fire({
      'x-request-id': 'req_existing',
    });
    expect(req.id).toBe('req_existing');
    expect(req.log).toBeDefined();
    expect(res.setHeader).toHaveBeenCalledWith('X-Request-Id', 'req_existing');
  });

  it('prod：headers 白名单，cookie/authorization 不落日志', async () => {
    vi.stubEnv('NODE_ENV', 'production');
    vi.resetModules();
    await fire({
      cookie: 'session=secret',
      authorization: 'Bearer token',
      'user-agent': 'curl/8',
      'content-type': 'application/json',
    });

    const [msg, payload] = logInfo.mock.calls[0];
    expect(msg).toBe('-> GET /api/test');
    expect(payload.type).toBe('->');
    const keys = Object.keys(payload.headers);
    expect(keys).not.toContain('cookie');
    expect(keys).not.toContain('authorization');
    expect(keys).toEqual(
      expect.arrayContaining(['user-agent', 'content-type']),
    );
  });

  it('dev：headers 全量保留便于调试，但凭据照样不落——日志文件经读接口对 agent 可见', async () => {
    await fire({
      cookie: 'session=secret',
      authorization: 'Bearer token',
      'proxy-authorization': 'Basic abc',
      'x-api-key': 'sk-live-123',
      'x-session-token': 'st_456',
      'user-agent': 'curl/8',
      'x-custom': 'debug-hint',
    });

    const [, payload] = logInfo.mock.calls[0];
    const keys = Object.keys(payload.headers);
    expect(keys).toEqual(expect.arrayContaining(['user-agent', 'x-custom']));
    for (const name of [
      'cookie',
      'authorization',
      'proxy-authorization',
      'x-api-key',
      'x-session-token',
    ]) {
      expect(keys).not.toContain(name);
    }
    const text = JSON.stringify(payload);
    for (const secret of [
      'session=secret',
      'Bearer token',
      'Basic abc',
      'sk-live-123',
      'st_456',
    ]) {
      expect(text).not.toContain(secret);
    }
  });
});

describe('RequestIdMiddleware × AuthGuard（会话查询的每请求记忆化）', () => {
  /** 真实的 AuthService（记忆化逻辑在它里面），只把 better-auth 的会话查询换成计数器。 */
  const countingAuthService = (getSession: ReturnType<typeof vi.fn>) =>
    Object.assign(Object.create(AuthService.prototype), {
      auth: { api: { getSession } },
    }) as AuthService;

  /** 走一遍请求前半程：中间件 → 访问日志 → Guard。 */
  const through = async (authService: AuthService) => {
    const req = {
      headers: { cookie: 'session=secret' },
      method: 'GET',
      originalUrl: '/api/test',
    } as unknown as Request & { user?: { id: string } };
    const res = { setHeader: vi.fn(), on: vi.fn() } as unknown as Response;
    const guard = new AuthGuard(
      { getAllAndOverride: () => false } as never,
      authService,
    );
    const guarded = new Promise<unknown>((resolve, reject) =>
      new RequestIdMiddleware(authService).use(req, res, () =>
        guard
          .canActivate({
            switchToHttp: () => ({ getRequest: () => req }),
            getHandler: () => undefined,
            getClass: () => undefined,
          } as never)
          .then(resolve, reject),
      ),
    );
    return { req, guarded };
  };

  it('已登录：中间件装配与 Guard 一共只查一次会话库，Guard 拿到的就是记忆里的用户', async () => {
    const getSession = vi.fn(async () => ({
      session: { token: 'sess_1' },
      user: { id: 'user_1' },
    }));
    const { req, guarded } = await through(countingAuthService(getSession));

    await expect(guarded).resolves.toBe(true);
    expect(req.user?.id).toBe('user_1');
    expect(getSession).toHaveBeenCalledTimes(1);
  });

  it('未登录：同样只查一次，Guard 回 401', async () => {
    const getSession = vi.fn(async () => null);
    const { guarded } = await through(countingAuthService(getSession));

    await expect(guarded).rejects.toMatchObject({ status: 401 });
    expect(getSession).toHaveBeenCalledTimes(1);
  });
});
