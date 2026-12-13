import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// 多实例测试的真实 server 子进程:独立 env 文件(独立 PORT) + 可选的 providers 配置。
// 直接 node --import tsx 启动(不经 tsx CLI——它会再 fork 一层,child.pid 就对不上作业 owner 的 "hostname:pid")。

export interface ServerChild {
  name: string;
  base: string;
  child: import('node:child_process').ChildProcess;
  envFile: string;
  /** 日志尾部(断言失败时随错误信息打印,免得只能看到 "not healthy")。 */
  output: string;
  exit: Promise<void>;
}

export async function spawnServer(
  name: string,
  port: number,
  providersConfig?: string,
): Promise<ServerChild> {
  const base = (await fs.readFile('.env.development', 'utf8')).replace(
    /^PORT=.*$/m,
    `PORT=${port}`,
  );
  const envFile = path.join(
    tmpdir(),
    `langvis-multi-${process.pid}-${name}.env`,
  );
  const extras = providersConfig
    ? `\nLANGVIS_PROVIDERS_CONFIG=${providersConfig}`
    : '';
  await fs.writeFile(envFile, `${base}${extras}\n`);

  const child = spawn(
    process.execPath,
    ['--import', 'tsx', 'src/server/index.ts'],
    {
      env: {
        ...process.env,
        NODE_ENV: 'development',
        LANGVIS_ENV_FILE: envFile,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );
  const server: ServerChild = {
    name,
    base: `http://127.0.0.1:${port}`,
    child,
    envFile,
    output: '',
    exit: new Promise(resolve => child.once('exit', () => resolve())),
  };
  // 管道必须持续排空,否则写满 64KB 缓冲区后子进程阻塞在日志写入上。
  const collect = (d: Buffer) => {
    server.output = (server.output + d.toString()).slice(-20_000);
  };
  child.stdout!.on('data', collect);
  child.stderr!.on('data', collect);
  return server;
}

export async function waitHealthy(
  server: ServerChild,
  timeoutMs = 90_000,
): Promise<unknown> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const res = await fetch(`${server.base}/api/health`);
      if (res.ok) return await res.json();
    } catch {
      // 未就绪,继续轮询
    }
    if (Date.now() > deadline) {
      throw new Error(
        `${server.name} not healthy within ${timeoutMs}ms\n${server.output}`,
      );
    }
    await new Promise(r => setTimeout(r, 300));
  }
}

/** 优雅关停(SIGTERM → 等 8s → SIGKILL),并清掉 env 文件。已退出的进程直接跳过。 */
export async function stopServer(server: ServerChild): Promise<void> {
  const { child } = server;
  if (child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
    await Promise.race([
      server.exit,
      new Promise<void>(resolve => {
        setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 8000).unref();
      }),
    ]);
  }
  await fs.rm(server.envFile, { force: true });
}
