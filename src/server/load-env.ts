import dotenv from 'dotenv';
import nodePath from 'node:path';

// 全进程唯一 dotenv 加载点（index/tracing/CLI 三入口共享），须为入口第一 import：
// OTLP env/日志级别/连接参数依赖它在业务模块求值前就位（ESM 缓存只求值一次）。
dotenv.config({
  path: nodePath.resolve(
    process.cwd(),
    process.env.NODE_ENV === 'production' ? '.env' : '.env.development',
  ),
  override: true,
});
