import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { signals, type SignalMap } from '@/server/shared/signal';
import { SlowQueryLogger } from '@/server/infrastructure/database/slow-query.logger';

// TypeORM 日志器只留慢查询：字面量与数字换成占位、空白压平、截到上限；关掉（0）一条不发。
const seen: SignalMap['db.slowQuery'][] = [];
let off: () => void;

beforeEach(() => {
  seen.length = 0;
  off = signals.on('db.slowQuery', s => seen.push(s));
});
afterEach(() => {
  off();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe('SlowQueryLogger', () => {
  it('logQuerySlow → 信号：语句脱敏（字面量与参数值不进记录）、空白压平', () => {
    const logger = new SlowQueryLogger();
    logger.logQuerySlow(
      312,
      "SELECT * FROM users  WHERE email = 'a@b.c' AND id = 42\n  AND   name = 'x''y'",
      ['secret'],
      undefined,
    );
    expect(seen).toEqual([
      {
        ms: 312,
        sql: "SELECT * FROM users WHERE email = '?' AND id = ? AND name = '?'",
      },
    ]);
    expect(seen[0]!.sql).not.toContain('a@b.c');
    expect(seen[0]!.sql).not.toContain('42');
  });

  it('语句摘要截到 slowQuerySqlMaxChars；其余日志方法一条不发', () => {
    const logger = new SlowQueryLogger();
    logger.logQuerySlow(5, `SELECT ${'x'.repeat(500)}`);
    expect(seen[0]!.sql).toHaveLength(200);
    // TypeORM 会带参数调它们；这里只验一条不发
    (logger.logQuery as (...a: unknown[]) => void)('SELECT 1');
    (logger.logQueryError as (...a: unknown[]) => void)('boom', 'SELECT 1');
    (logger.logSchemaBuild as (...a: unknown[]) => void)('CREATE TABLE t');
    (logger.logMigration as (...a: unknown[]) => void)('ADD COLUMN x');
    (logger.log as (...a: unknown[]) => void)('info', 'SELECT 1');
    expect(seen).toHaveLength(1);
  });

  it('LANGVIS_SLOW_QUERY_MS=0：关闭，不发信号', async () => {
    vi.stubEnv('LANGVIS_SLOW_QUERY_MS', '0');
    const { SlowQueryLogger: Fresh } = await import(
      '@/server/infrastructure/database/slow-query.logger'
    );
    new Fresh().logQuerySlow(9999, 'SELECT pg_sleep(10)');
    expect(seen).toEqual([]);
  });
});
