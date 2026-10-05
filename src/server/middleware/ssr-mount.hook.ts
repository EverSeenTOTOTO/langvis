import { Inject, Injectable } from '@nestjs/common';
import type { OnApplicationBootstrap } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';
import type { Express } from 'express';
import type { AuthPort } from '@/server/modules/user/domain/port/auth.port';
import { AUTH_PORT } from '@/server/modules/user/user.di-tokens';
import { mountSsr } from './ssr';
import { ssrRequestContext } from './requestId';

// SSR 挂载钩子：onApplicationBootstrap（全部路由注册后）自动挂载 catch-all，时机与顺序由框架
// 生命周期保证（Nest 版 RegistrationBean）；SSR 不经 Nest middleware，请求上下文在此套用。
@Injectable()
export class SsrMountHook implements OnApplicationBootstrap {
  constructor(
    @Inject(AUTH_PORT) private readonly authService: AuthPort,
    @Inject(HttpAdapterHost) private readonly adapterHost: HttpAdapterHost,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    const app = this.adapterHost.httpAdapter.getInstance<Express>();
    app.use(ssrRequestContext(this.authService));
    await mountSsr(app, this.authService);
  }
}
