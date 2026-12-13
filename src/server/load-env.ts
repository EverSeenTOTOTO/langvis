import dotenv from 'dotenv';
import nodePath from 'node:path';

// 全进程唯一 dotenv 加载点（index/tracing/CLI 三入口共享），须为入口第一 import：OTLP env/日志级别/连接参数
// 依赖它在业务模块求值前就位。LANGVIS_ENV_FILE 指定环境文件(多实例测试给子进程独立 PORT);文件里没有的键保留既有值。
dotenv.config({
  path: nodePath.resolve(
    process.cwd(),
    process.env.LANGVIS_ENV_FILE ??
      (process.env.NODE_ENV === 'production' ? '.env' : '.env.development'),
  ),
  override: true,
});
