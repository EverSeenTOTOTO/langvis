import { Inject } from '@nestjs/common';
import { Settings, SettingsEntity } from '@/shared/entities/Settings';
import type { SettingsRepositoryPort } from '../../domain/port/settings.repository.port';
import { DatabaseService } from '@/server/infrastructure/database/database.service';

export class SettingsRepository implements SettingsRepositoryPort {
  constructor(@Inject(DatabaseService) private readonly db: DatabaseService) {}

  async findByUserId(userId: string): Promise<Settings | null> {
    const repo = this.db.getRepository(SettingsEntity);
    return repo.findOne({ where: { userId } });
  }

  async create(userId: string, defaults: Partial<Settings>): Promise<Settings> {
    const repo = this.db.getRepository(SettingsEntity);
    // 两个首次读并发时第二个 INSERT 会撞主键：忽略冲突再读回，两边都拿到同一行。
    await repo
      .createQueryBuilder()
      .insert()
      .into(SettingsEntity)
      .values({ userId, ...defaults })
      .orIgnore(true)
      .execute();
    const settings = await this.findByUserId(userId);
    if (!settings)
      throw new Error(`Settings row missing after insert: ${userId}`);
    return settings;
  }

  async updateByUserId(
    userId: string,
    data: Partial<Pick<Settings, 'themeMode' | 'locale'>>,
  ): Promise<void> {
    const repo = this.db.getRepository(SettingsEntity);
    await repo.update({ userId }, data);
  }
}
