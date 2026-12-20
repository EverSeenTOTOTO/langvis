import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LogFileReader } from '@/server/modules/observability/infrastructure/log-file.reader';

// 日志条目查询：按窗口选小时文件、流式扫、按追踪标识与运行过滤，关联字段与元数据分开。
let dir: string;
const now = new Date();
const stamp = (d: Date) => {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}`;
};

const line = (o: Record<string, unknown>) =>
  JSON.stringify({
    timestamp: '2026-12-20 10:00:00',
    level: 'info',
    message: 'x',
    ...o,
  });

async function write(name: string, lines: string[]) {
  await fs.writeFile(path.join(dir, name), `${lines.join('\n')}\n`);
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(tmpdir(), 'langvis-logs-'));
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('LogFileReader', () => {
  it('按 traceId 过滤；runId 与 level 再筛；关联字段提升、其余进 meta', async () => {
    await write(`langvis-${stamp(now)}.log`, [
      line({
        traceId: 'req_a',
        runId: 'run_1',
        message: '-> POST /api/x',
        method: 'POST',
      }),
      line({ traceId: 'req_a', runId: 'run_2', level: 'warn', scope: 'parse' }),
      line({ traceId: 'req_b', message: 'other request' }),
      'not json at all',
      line({
        traceId: 'req_a',
        runId: 'run_1',
        level: 'error',
        scope: 'tool',
        callId: 'tc_1',
      }),
    ]);
    const reader = new LogFileReader(dir);
    const all = await reader.query({
      traceId: 'req_a',
      from: new Date(now.getTime() - 60_000),
      to: new Date(now.getTime() + 60_000),
      limit: 100,
      order: 'asc',
    });
    expect(all.scannedFiles).toBe(1);
    expect(all.truncated).toBe(false);
    expect(all.entries.map(e => [e.level, e.runId, e.meta.scope])).toEqual([
      ['info', 'run_1', undefined],
      ['warn', 'run_2', 'parse'],
      ['error', 'run_1', 'tool'],
    ]);
    expect(all.entries[0]).toMatchObject({
      message: '-> POST /api/x',
      traceId: 'req_a',
      runId: 'run_1',
    });
    expect(all.entries[0].meta).toEqual({ method: 'POST' });
    expect(all.entries[0].timestamp).toMatch(/^2026-12-20T/);
    expect(all.entries[2]!.meta).toEqual({ scope: 'tool', callId: 'tc_1' });

    const errors = await reader.query({
      traceId: 'req_a',
      from: new Date(now.getTime() - 60_000),
      to: new Date(now.getTime() + 60_000),
      level: 'error',
      limit: 100,
      order: 'desc',
    });
    expect(errors.entries.map(e => e.meta.scope)).toEqual(['tool']);

    const run2 = await reader.query({
      traceId: 'req_a',
      runId: 'run_2',
      from: new Date(now.getTime() - 60_000),
      to: new Date(now.getTime() + 60_000),
      limit: 100,
      order: 'asc',
    });
    expect(run2.entries.map(e => e.level)).toEqual(['warn']);
  });

  it('limit 之外标 truncated；窗口里没有文件的时段不扫；没有 traceId 的行不命中', async () => {
    await write(`langvis-${stamp(now)}.log`, [
      line({ message: 'no trace here' }),
      ...Array.from({ length: 5 }, (_, i) => line({ traceId: 'req_c', n: i })),
    ]);
    const reader = new LogFileReader(dir);
    const res = await reader.query({
      traceId: 'req_c',
      from: new Date(now.getTime() - 3 * 3600_000),
      to: new Date(now.getTime() + 60_000),
      limit: 2,
      order: 'asc',
    });
    expect(res.entries).toHaveLength(2);
    expect(res.truncated).toBe(true);
    expect(res.scannedFiles).toBe(1);
  });
});
