import { Inject } from '@nestjs/common';
import type { Settings } from '@/shared/entities/Settings';
import { LocaleService } from '@/server/modules/settings/infrastructure/locale.service';
import { SETTINGS_REPOSITORY } from '../settings.di-tokens';
import { signals } from '@/server/shared/signal';
import type { SettingsRepositoryPort } from '../domain/port/settings.repository.port';

export class SettingsService {
  constructor(
    @Inject(LocaleService) private localeService: LocaleService,
    @Inject(SETTINGS_REPOSITORY)
    private readonly repo: SettingsRepositoryPort,
  ) {}

  async getOrCreateSettings(userId: string): Promise<Settings> {
    let settings = await this.repo.findByUserId(userId);

    if (!settings) {
      settings = await this.repo.create(userId, {
        themeMode: 'dark',
        locale: 'en_US',
        observabilityEnabled: true,
      });
    }

    return settings;
  }

  async updateSettings(
    userId: string,
    data: Partial<
      Pick<Settings, 'themeMode' | 'locale' | 'observabilityEnabled'>
    >,
  ): Promise<Settings> {
    // 先确保有行再更新：新用户没有设置行时 update 影响 0 行，改动静默丢失。
    await this.getOrCreateSettings(userId);
    await this.repo.updateByUserId(userId, data);
    // 各处按用户缓存的设置（可观测性开关）随之失效，改了立刻对新运行生效。
    signals.emit('settings.updated', { userId });
    return this.getOrCreateSettings(userId);
  }

  async getSettingsWithTranslations(userId: string): Promise<{
    themeMode: string;
    locale: string;
    observabilityEnabled: boolean;
    translations: Record<string, string>;
  }> {
    await this.localeService.initialize();
    const settings = await this.getOrCreateSettings(userId);
    const translations = this.localeService.getTranslations(settings.locale);

    return {
      themeMode: settings.themeMode,
      locale: settings.locale,
      observabilityEnabled: settings.observabilityEnabled,
      translations,
    };
  }
}
