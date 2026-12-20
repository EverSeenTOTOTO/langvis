import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { Inject, Injectable, type OnApplicationShutdown } from '@nestjs/common';
import { WebSocketServer, type WebSocket } from 'ws';
import pty, { type IPty } from '@lydell/node-pty';
import type { AuthPort } from '@/server/modules/user/domain/port/auth.port';
import { AUTH_PORT } from '@/server/modules/user/user.di-tokens';
import type { WorkspacePort } from '@/server/infrastructure/workspace/workspace.port';
import { WORKSPACE_PORT } from '@/server/infrastructure/workspace/workspace.port';
import { TERMINAL_WS_CLOSE_CLI_MISSING } from '@/shared/constants';
import Logger from '@/server/utils/logger';

const logger = Logger.child({ source: 'TerminalServer' });

const TERMINAL_WS_PATH = '/api/terminal/ws';
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;

/** CLI 可执行入口：单用户自部署默认仓内相对路径，env 可覆盖。 */
const cliEntry = () =>
  process.env.LANGVIS_CLI_PATH ??
  path.resolve(process.cwd(), '../langvis-cli/bundle/gemini.js');

/** upgrade 请求的 http.IncomingMessage → AuthService 需要的 express Request 形状（仅用 headers）。 */
function extractSessionCookie(req: IncomingMessage): string | undefined {
  const cookie = req.headers.cookie;
  if (!cookie) return undefined;
  // includes 匹配 + 条件补 Secure 属性：服务端 secure 模式只认 __Secure- 前缀名（不能剥），
  // 而 CLI 的 tough-cookie 按 RFC6265bis 前缀规则拒存无 Secure 属性的 __Secure- 名（浏览器 Cookie 头不带属性）。
  const hit = cookie
    .split(';')
    .map(part => part.trim())
    .find(part => part.includes('better-auth.session_token='));
  return hit?.startsWith('__Secure-') ? `${hit}; Secure` : hit;
}

function resolveColsRows(req: IncomingMessage): {
  cols: number;
  rows: number;
} {
  const url = new URL(req.url ?? '', 'http://internal');
  const cols = Number(url.searchParams.get('cols'));
  const rows = Number(url.searchParams.get('rows'));
  return {
    cols: Number.isInteger(cols) && cols > 0 ? cols : DEFAULT_COLS,
    rows: Number.isInteger(rows) && rows > 0 ? rows : DEFAULT_ROWS,
  };
}

/** 浏览器 → CLI 的控制帧（resize）；其余按终端输入直传。 */
function isResizeFrame(data: unknown): data is { cols: number; rows: number } {
  if (typeof data !== 'string') return false;
  if (!data.startsWith('{"type":"resize"')) return false;
  try {
    const parsed = JSON.parse(data) as {
      type?: string;
      cols?: unknown;
      rows?: unknown;
    };
    return (
      parsed.type === 'resize' &&
      Number.isInteger(parsed.cols) &&
      Number.isInteger(parsed.rows) &&
      (parsed.cols as number) > 0 &&
      (parsed.rows as number) > 0
    );
  } catch {
    return false;
  }
}

// 终端托管：浏览器终端画布 ⇄ ws ⇄ PTY ⇄ langvis CLI。
// 挂在 http upgrade 事件上（express 中间件不覆盖 upgrade，鉴权手动做）；组合根只 attach(httpServer)。
@Injectable()
export class TerminalServer implements OnApplicationShutdown {
  // PTY 默认工作区：/tmp/langvis-workspace 下随机目录（generateEphemeralPath 同源），
  // 每服务进程一个（刷新复用、重启换新）；LANGVIS_CLI_CWD 显式覆盖时优先。
  private defaultCliCwd: Promise<string> | undefined;

  // 活跃 ws ⇄ PTY 会话表：upgraded socket 不被 httpServer.closeAllConnections 追踪，
  // 关停须从这里主动终结，否则 adapter 的 server.close() 永远等不到排干。
  private readonly sessions = new Map<WebSocket, IPty>();

  constructor(
    @Inject(AUTH_PORT)
    private readonly authService: AuthPort,
    @Inject(WORKSPACE_PORT)
    private readonly workspaceService: WorkspacePort,
  ) {}

  attach(server: {
    on: (
      event: 'upgrade',
      listener: (req: IncomingMessage, socket: Duplex, head: Buffer) => void,
    ) => void;
  }): void {
    const wss = new WebSocketServer({ noServer: true });

    server.on('upgrade', async (req, socket, head) => {
      const url = new URL(req.url ?? '/', 'http://internal');
      if (url.pathname !== TERMINAL_WS_PATH) return;

      try {
        const user = await this.authService.getUser(req.headers.cookie ?? '');
        if (!user) throw new Error('unauthenticated');
      } catch {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
        return;
      }

      let cwd: string;
      try {
        cwd = await this.resolveCwd();
      } catch (err) {
        // cwd 备置失败（如 LANGVIS_CLI_CWD 指向不可创建路径）不能静默挂起 upgrade
        logger.error(`Failed to prepare CLI cwd: ${(err as Error).message}`);
        socket.write('HTTP/1.1 500 Internal Server Error\r\n\r\n');
        socket.destroy();
        return;
      }

      // 终端程序缺失要在升级前知道：PTY 启动即退，浏览器只会看到无限「connection lost」——
      // 升级后先送一行人话再以约定码关闭，浏览器据此停止重连。
      const cliMissing = !(await fs.access(cliEntry()).then(
        () => true,
        () => false,
      ));
      if (cliMissing) {
        logger.error(
          `Terminal program not found at ${cliEntry()} (set LANGVIS_CLI_PATH or build langvis-cli)`,
        );
      }

      wss.handleUpgrade(req, socket, head, ws => {
        this.handleConnection(ws, req, cwd, cliMissing);
      });
    });

    logger.info(`Terminal ws ready at ${TERMINAL_WS_PATH}`);
  }

  // LANGVIS_CLI_CWD = 固定工作区（进程重启不换新，终端重连即 resume 同一会话）；
  // 缺省 = /tmp/langvis-workspace 下随机目录（每进程一个，重启换新）。
  private resolveCwd(): Promise<string> {
    return (this.defaultCliCwd ??= (async () => {
      const configured = process.env.LANGVIS_CLI_CWD;
      const dir = configured ?? this.workspaceService.generateEphemeralPath();
      await fs.mkdir(dir, { recursive: true });
      return dir;
    })());
  }

  /** 单条 ws 连接 = 一个 PTY 会话 = 一个 CLI 进程；断开即杀（刷新由新进程 resume 会话）。 */
  private handleConnection(
    ws: WebSocket,
    req: IncomingMessage,
    cwd: string,
    cliMissing: boolean,
  ): void {
    if (cliMissing) {
      ws.send(
        `\r\n\x1b[31mlangvis: terminal program not found: ${cliEntry()}\x1b[0m\r\nbuild it in langvis-cli (make build && make bundle) or point LANGVIS_CLI_PATH at it.\r\n`,
      );
      ws.close(TERMINAL_WS_CLOSE_CLI_MISSING, 'terminal program not found');
      return;
    }
    const entry = cliEntry();
    const { cols, rows } = resolveColsRows(req);
    // CLI 的 serverBase 须与浏览器同协议：https 下 cookie 带 Secure 标志，
    // tough-cookie 拒向 http URL 存取 Secure cookie → CLI 裸奔 401 login required。
    const forwardedProto = req.headers['x-forwarded-proto'];
    const proto = Array.isArray(forwardedProto)
      ? forwardedProto[0]
      : forwardedProto;
    const origin =
      process.env.LANGVIS_SERVER_URL ??
      (req.headers.host
        ? `${proto ?? 'http'}://${req.headers.host}`
        : 'http://localhost:3000');

    const env: Record<string, string> = {
      ...process.env,
      LANGVIS_SERVER_URL: origin,
      LANGVIS_SESSION_COOKIE: extractSessionCookie(req) ?? '',
      GEMINI_CLI_TRUST_WORKSPACE: 'true',
      TERM: 'xterm-256color',
    } as Record<string, string>;

    const proc = pty.spawn(process.execPath, [entry], {
      name: 'xterm-256color',
      cols,
      rows,
      cwd,
      env,
    });
    logger.info(`PTY session started (pid ${proc.pid})`);
    this.sessions.set(ws, proc);

    proc.onData(data => {
      if (ws.readyState === ws.OPEN) ws.send(data);
    });
    proc.onExit(({ exitCode }) => {
      logger.info(`PTY exited (${exitCode})`);
      this.sessions.delete(ws);
      ws.close();
    });

    ws.on('message', data => {
      const text = data.toString();
      if (isResizeFrame(text)) {
        const frame = JSON.parse(text) as { cols: number; rows: number };
        try {
          proc.resize(frame.cols, frame.rows);
        } catch {
          // PTY 已退出（master fd 关闭，ioctl 抛 EBADF）：会话随 onExit 清理，
          // 吞掉即可——冒泡成 uncaughtException 会崩整个服务进程（曾连带掐死在飞的 LLM 请求）。
        }
        return;
      }
      proc.write(text);
    });
    ws.on('close', () => {
      this.sessions.delete(ws);
      proc.kill();
    });
    ws.on('error', () => {
      this.sessions.delete(ws);
      proc.kill();
    });
  }

  /** 终结全部会话：杀 PTY + 摧毁 ws socket（触发各自既有的清理路径）。 */
  closeAll(): void {
    for (const [ws, proc] of this.sessions) {
      proc.kill();
      ws.terminate();
    }
    this.sessions.clear();
  }

  // Nest 12 的 dispose()（adapter close 等连接排干）先于 shutdown 钩子执行，
  // 有存活 ws 时本钩子永远轮不到——真正的收口在组合根关停入口的显式 closeAll()。
  onApplicationShutdown(): void {
    this.closeAll();
  }
}
