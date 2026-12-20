import type { Logger as TypeOrmLogger, QueryRunner } from 'typeorm';
import { signals } from '@/server/shared/signal';
import { observabilityPolicy } from '@/server/shared/observability-policy';

/** 字面量换成占位（含 SQL 的 '' 与反斜杠转义）、空白压成一格、截到上限：参数值不进记录。 */
function summarize(query: string): string {
  return query
    .replace(/'(?:[^'\\]|\\.|'')*'/g, "'?'")
    .replace(/\b\d+(?:\.\d+)?\b/g, '?')
    .replace(/\s+/g, ' ')
    .slice(0, observabilityPolicy.slowQuerySqlMaxChars);
}

/** TypeORM 日志器：只留 logQuerySlow（超过 maxQueryExecutionTime 的单条查询）→ 信号；其余一条不记。 */
export class SlowQueryLogger implements TypeOrmLogger {
  logQuery = (): void => undefined;
  logQueryError = (): void => undefined;
  logSchemaBuild = (): void => undefined;
  logMigration = (): void => undefined;
  log = (): void => undefined;

  logQuerySlow(
    time: number,
    query: string,
    _parameters?: unknown[],
    _runner?: QueryRunner,
  ): void {
    if (observabilityPolicy.slowQueryMs <= 0) return;
    signals.emit('db.slowQuery', { ms: time, sql: summarize(query) });
  }
}
