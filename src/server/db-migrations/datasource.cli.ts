import { DataSource } from 'typeorm';
// CLI 入口（migration:generate/run/revert/show 经 -d 加载此文件）不走 index.ts，
// 第一 import 共享的 env 加载点保连接参数就位。
import '@/server/load-env';
import { buildDataSourceOptions } from '../infrastructure/database/datasource-options';

export const AppDataSource = new DataSource(buildDataSourceOptions());
