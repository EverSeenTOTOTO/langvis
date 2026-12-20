import { Inject } from '@nestjs/common';
import type { Settings } from '@/shared/entities/Settings';
import {
  LocaleService,
  UnsupportedLocaleError,
} from '@/server/modules/settings/infrastructure/locale.service';
import { SETTINGS_REPOSITORY } from '../settings.di-tokens';
import { signals } from '@/server/shared/signal';
import type { SettingsRepositoryPort } from '../domain/port/settings.repository.port';

export const DEFAULT_SETTINGS = {
  themeMode: 'dark',
  locale: 'en_US',
  observabilityEnabled: true,
} as const;

export class SettingsService {
  constructor(
    @Inject(LocaleService) private localeService: LocaleService,
    @Inject(SETTINGS_REPOSITORY)
    private readonly repo: SettingsRepositoryPort,
  ) {}

  async getOrCreateSettings(userId: string): Promise<Settings> {
    let settings = await this.repo.findByUserId(userId);

    if (!settings) {
      settings = await this.repo.create(userId, { ...DEFAULT_SETTINGS });
    }

    return settings;
  }

  async updateSettings(
    userId: string,
    data: {
      themeMode?: Settings['themeMode'] | null;
      locale?: string | null;
      observabilityEnabled?: boolean | null;
    },
  ): Promise<Settings> {
    // null 与没传一回事：DTO 的可空是 ajv 对可选字段的类型要求，不是「置空」语义。
    const patch = Object.fromEntries(
      Object.entries(data).filter(([, value]) => value != null),
    ) as Partial<
      Pick<Settings, 'themeMode' | 'locale' | 'observabilityEnabled'>
    >;
    if (patch.locale !== undefined) {
      await this.localeService.initialize();
      if (!this.localeService.isSupported(patch.locale)) {
        throw new UnsupportedLocaleError(patch.locale);
      }
    }
    // 先确保有行再更新：新用户没有设置行时 update 影响 0 行，改动静默丢失。
    await this.getOrCreateSettings(userId);
    await this.repo.updateByUserId(userId, patch);
    // 各处按用户缓存的设置（可观测性开关）随之失效，改了立刻对新运行生效。
    signals.emit('settings.updated', { userId });
    return this.getOrCreateSettings(userId);
  }

  async getSettingsWithTranslations(userId: string): Promise<{
    themeMode: string;
    locale: string;
    observabilityEnabled: boolean;
    translations: Record<string, string>;
    locales: string[];
  }> {
    await this.localeService.initialize();
    const settings = await this.getOrCreateSettings(userId);
    // 库里存着文案目录里没有的语言（清单随目录变）时回退到默认语言，不让页面显示一堆键名。
    const locale = this.localeService.isSupported(settings.locale)
      ? settings.locale
      : DEFAULT_SETTINGS.locale;

    return {
      themeMode: settings.themeMode,
      locale,
      observabilityEnabled: settings.observabilityEnabled,
      translations: this.localeService.getTranslations(locale),
      locales: this.localeService.getSupportedLocales(),
    };
  }
}
