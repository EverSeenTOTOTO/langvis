import { createReadStream, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { createGunzip } from 'node:zlib';
import { observabilityPolicy } from '@/server/shared/observability-policy';
import { LOG_DIR } from '@/server/utils/logger';

export interface LogEntry {
  timestamp: string;
  level: string;
  source: string | null;
  message: string;
  traceId: string | null;
  runId: string | null;
  conversationId: string | null;
  meta: Record<string, unknown>;
}

export interface LogQueryResult {
  entries: LogEntry[];
  scannedFiles: number;
  truncated: boolean;
}

export interface LogQuery {
  traceId: string;
  runId?: string | null;
  from: Date;
  to: Date;
  level?: string | null;
  limit: number;
  order: 'asc' | 'desc';
}

const LEVELS = ['debug', 'info', 'warn', 'error'];
const CORRELATED = new Set([
  'timestamp',
  'level',
  'source',
  'message',
  'traceId',
  'runId',
  'conversationId',
]);

/** 日志文件按小时切（winston DailyRotateFile）：按窗口选文件、流式扫、按追踪标识过滤——全环境单行 JSON。 */
export class LogFileReader {
  constructor(private readonly logDir: string = LOG_DIR) {}

  private hoursBetween(from: Date, to: Date): Date[] {
    const hours: Date[] = [];
    const cursor = new Date(from);
    cursor.setMinutes(0, 0, 0);
    while (cursor < to && hours.length < observabilityPolicy.logQueryMaxFiles) {
      hours.push(new Date(cursor));
      cursor.setHours(cursor.getHours() + 1);
    }
    return hours;
  }

  private fileFor(hour: Date): { path: string; gz: boolean } | null {
    const pad = (n: number) => String(n).padStart(2, '0');
    const stamp = `${hour.getFullYear()}-${pad(hour.getMonth() + 1)}-${pad(hour.getDate())}-${pad(hour.getHours())}`;
    const plain = `${this.logDir}/langvis-${stamp}.log`;
    if (existsSync(plain)) return { path: plain, gz: false };
    const gz = `${plain}.gz`;
    if (existsSync(gz)) return { path: gz, gz: true };
    return null;
  }

  private lines(path: string, gz: boolean): AsyncGenerator<string> {
    const stream = createReadStream(path);
    const rl = createInterface({
      input: gz ? stream.pipe(createGunzip()) : stream,
      crlfDelay: Infinity,
    });
    return (async function* () {
      for await (const line of rl) yield line;
    })();
  }

  async query(q: LogQuery): Promise<LogQueryResult> {
    const minLevel = q.level ? LEVELS.indexOf(q.level) : 0;
    const matches: LogEntry[] = [];
    let scannedFiles = 0;
    for (const hour of this.hoursBetween(q.from, q.to)) {
      const file = this.fileFor(hour);
      if (!file) continue;
      scannedFiles += 1;
      for await (const line of this.lines(file.path, file.gz)) {
        if (!line.trim()) continue;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue;
        }
        if (parsed.traceId !== q.traceId) continue;
        if (q.runId && parsed.runId !== q.runId) continue;
        if (minLevel > 0 && LEVELS.indexOf(String(parsed.level)) < minLevel)
          continue;
        const meta: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(parsed))
          if (!CORRELATED.has(k)) meta[k] = v;
        matches.push({
          timestamp: toIso(String(parsed.timestamp ?? '')),
          level: String(parsed.level ?? ''),
          source: (parsed.source as string | undefined) ?? null,
          message: String(parsed.message ?? ''),
          traceId: (parsed.traceId as string | null) ?? null,
          runId: (parsed.runId as string | null) ?? null,
          conversationId: (parsed.conversationId as string | null) ?? null,
          meta,
        });
        // 多收一条就能判断截断；上限由策略定，别把内存吃光。
        if (matches.length > observabilityPolicy.logQueryMaxEntries) break;
      }
      if (matches.length > observabilityPolicy.logQueryMaxEntries) break;
    }
    const sorted = matches.sort((a, b) =>
      q.order === 'asc'
        ? a.timestamp.localeCompare(b.timestamp)
        : b.timestamp.localeCompare(a.timestamp),
    );
    const truncated = sorted.length > q.limit;
    return { entries: sorted.slice(0, q.limit), scannedFiles, truncated };
  }
}

/** winston 文件里的时间是本地 'YYYY-MM-DD HH:mm:ss'（无时区）：按本地时间解析，输出 ISO。 */
function toIso(stamp: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(stamp);
  if (!m) return stamp;
  return new Date(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6]),
  ).toISOString();
}
