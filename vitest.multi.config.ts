import { defineConfig } from 'vitest/config';
import swc from 'unplugin-swc';
import commonConfig from './config/vite.common';

// 多实例:子进程起真实 server(需 PG+Redis),验证跨进程行为;仅本机开发环境跑(make test-multi)。
// 同进程起不了两个实例(typeorm-transactional 全局注册表按进程隔离),多实例只能走子进程。
export default defineConfig({
  ...commonConfig({ mode: 'test' }),
  plugins: [
    swc.vite({
      jsc: {
        parser: { syntax: 'typescript', tsx: true, decorators: true },
        transform: {
          legacyDecorator: true,
          // 与 vitest.config 同步：对齐运行时（tsx/esbuild 无 design:paramtypes）
          decoratorMetadata: false,
          react: { runtime: 'automatic' },
        },
      },
    }),
  ],
  test: {
    include: ['tests/multi/**/*.test.ts'],
    globals: true,
    environment: 'node',
    setupFiles: ['reflect-metadata', './tests/setup/eventSource.ts'],
    testTimeout: 60_000,
    hookTimeout: 90_000,
    // 每文件独立 fork 进程（typeorm-transactional 全局注册表按进程隔离），
    // 串行执行避免端口/会话互扰；SSE 等长连接端点在文件内手动 abort。
    pool: 'forks',
    fileParallelism: false,
  },
});
