import 'reflect-metadata';
import path from 'node:path';
import dotenv from 'dotenv';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createServer } from '@/server/index';
import { DatabaseService } from '@/server/infrastructure/database/database.service';
import { SETTINGS_REPOSITORY } from '@/server/modules/settings/settings.di-tokens';
import type { SettingsRepositoryPort } from '@/server/modules/settings/domain/port/settings.repository.port';

// 设置仓储契约打真库：主键就是 userId，首次读并发时两边都得拿到同一行，而不是一个撞主键。
dotenv.config({ path: path.join(process.cwd(), '.env.development') });

let nestApp: Awaited<ReturnType<typeof createServer>>['nestApp'];
let settings: SettingsRepositoryPort;
let db: DatabaseService;
const userId = randomUUID(); // user.id 是 varchar(36)

beforeAll(async () => {
  const booted = await createServer();
  nestApp = booted.nestApp;
  settings = nestApp.get(SETTINGS_REPOSITORY, { strict: false });
  db = nestApp.get(DatabaseService, { strict: false });
  // 纯迁移链建的库没有列默认值，用户行的 NOT NULL 列要全给
  await db.dataSource.query(
    `INSERT INTO "user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt")
     VALUES ($1, 'e2e', $2, false, now(), now())`,
    [userId, `e2e-${userId.slice(0, 8)}@langvis.test`],
  );
}, 60_000);

afterAll(async () => {
  // settings 行随用户级联删除
  await db.dataSource.query(`DELETE FROM "user" WHERE "id" = $1`, [userId]);
  await nestApp.close();
});

describe('SettingsRepository —— 真库', () => {
  it('首次读并发建行：两边拿到同一行，谁也不撞主键', async () => {
    const defaults = {
      themeMode: 'dark',
      locale: 'en_US',
      observabilityEnabled: true,
    } as const;
    const [a, b] = await Promise.all([
      settings.create(userId, defaults),
      settings.create(userId, defaults),
    ]);
    expect(a.userId).toBe(userId);
    expect(b.userId).toBe(userId);
    expect(await settings.findByUserId(userId)).toMatchObject(defaults);
  });

  it('已有行时 create 不覆盖已有的值', async () => {
    await settings.updateByUserId(userId, { themeMode: 'light' });
    const again = await settings.create(userId, {
      themeMode: 'dark',
      locale: 'en_US',
      observabilityEnabled: true,
    });
    expect(again.themeMode).toBe('light');
  });
});
