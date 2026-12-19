import { execSync } from 'node:child_process';

// 构建注入（config/vite.server.ts 的 define）；开发环境（tsx 直跑）没有这个常量，启动时问一次 git。
declare const __LANGVIS_GIT_SHA__: string | undefined;

function readGitSha(): string {
  try {
    return execSync('git rev-parse --short HEAD', {
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .toString()
      .trim();
  } catch {
    return 'dev';
  }
}

/** 服务版本 = 代码提交号：运行记录按它分组，改一版代码就是另一个版本。 */
export const SERVICE_VERSION: string =
  typeof __LANGVIS_GIT_SHA__ === 'string' && __LANGVIS_GIT_SHA__
    ? __LANGVIS_GIT_SHA__
    : readGitSha();
