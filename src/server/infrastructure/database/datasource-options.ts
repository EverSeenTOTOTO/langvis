import type { DataSourceOptions } from 'typeorm';
import { ConversationEntity } from '@/shared/entities/Conversation';
import { ConversationEventEntity } from '@/shared/entities/ConversationEvent';
import { DocumentChunkEntity } from '@/shared/entities/DocumentChunk';
import { DocumentEntity } from '@/shared/entities/Document';
import { EmailEntity } from '@/shared/entities/Email';
import { JobEntity } from '@/shared/entities/Job';
import { RequestTraceEntity } from '@/shared/entities/RequestTrace';
import { RunCompactionEntity } from '@/shared/entities/RunCompaction';
import { RunModelCallEntity } from '@/shared/entities/RunModelCall';
import { RunRecordEntity } from '@/shared/entities/RunRecord';
import { RunStepEntity } from '@/shared/entities/RunStep';
import { RunToolCallEntity } from '@/shared/entities/RunToolCall';
import { SettingsEntity } from '@/shared/entities/Settings';
import {
  entities,
  migrations as authMigrations,
} from '@hedystia/better-auth-typeorm';
import { appMigrations } from '@/server/db-migrations';
import { observabilityPolicy } from '@/server/shared/observability-policy';
import { SlowQueryLogger } from './slow-query.logger';

// 共享 DataSource 配置——服务运行时（database.service.ts）与迁移 CLI
// （db-migrations/datasource.cli.ts）同源。synchronize 关闭：schema 变更走受控迁移。
export function buildDataSourceOptions(): DataSourceOptions {
  return {
    type: 'postgres',
    // 运行时经 dotenv 进 process.env（tsx 直跑/Node prod 通用）；vite 构建路径同值注入。
    host: process.env.VITE_PG_HOST,
    port: Number(process.env.VITE_PG_PORT),
    username: process.env.VITE_PG_USERNAME,
    password: process.env.VITE_PG_PASSWORD,
    database: process.env.VITE_PG_DATABASE,
    // 快速失败：DB 不可达时 pg 默认无 connect timeout，会静默挂到内核 TCP 超时（分钟级）
    connectTimeoutMS: 10_000,
    synchronize: false,
    // 常规查询日志全关；超过 slowQueryMs 的单条经 SlowQueryLogger 进运行记录（可观测性基线 §5）。
    logging: false,
    logger: new SlowQueryLogger(),
    maxQueryExecutionTime: observabilityPolicy.slowQueryMs,
    entities: [
      ...entities,
      ConversationEntity,
      ConversationEventEntity,
      DocumentEntity,
      DocumentChunkEntity,
      EmailEntity,
      JobEntity,
      SettingsEntity,
      RunRecordEntity,
      RunStepEntity,
      RunModelCallEntity,
      RunToolCallEntity,
      RunCompactionEntity,
      RequestTraceEntity,
    ],
    migrations: [...authMigrations, ...appMigrations],
    migrationsRun: true,
  };
}
