import { describe, expect, it, vi } from 'vitest';
import type { Settings } from '@/shared/entities/Settings';
import { SettingsService } from '@/server/modules/settings/application/settings.service';
import { LocaleService } from '@/server/modules/settings/infrastructure/locale.service';
import type { SettingsRepositoryPort } from '@/server/modules/settings/domain/port/settings.repository.port';
import { signals } from '@/server/shared/signal';

const row = (overrides: Partial<Settings> = {}): Settings => ({
  userId: 'u1',
  themeMode: 'dark',
  locale: 'en_US',
  observabilityEnabled: true,
  ...overrides,
});

const makeRepo = (initial: Settings | null) => {
  let stored = initial;
  const repo = {
    findByUserId: vi.fn(async () => stored),
    create: vi.fn(async (_userId: string, defaults: Partial<Settings>) => {
      stored = row(defaults);
      return stored;
    }),
    updateByUserId: vi.fn(async (_userId: string, data: Partial<Settings>) => {
      stored = { ...stored!, ...data };
    }),
  };
  return {
    repo: repo as unknown as SettingsRepositoryPort,
    spies: repo,
    stored: () => stored,
  };
};

describe('SettingsService', () => {
  it('没有偏好行时按默认建一行', async () => {
    const { repo, spies } = makeRepo(null);
    const service = new SettingsService(new LocaleService(), repo);

    const settings = await service.getOrCreateSettings('u1');

    expect(spies.create).toHaveBeenCalledWith('u1', {
      themeMode: 'dark',
      locale: 'en_US',
      observabilityEnabled: true,
    });
    expect(settings).toMatchObject({ themeMode: 'dark', locale: 'en_US' });
  });

  it('改之前先保证有行——新用户的第一次改动不会落在零行上', async () => {
    const { repo, spies } = makeRepo(null);
    const service = new SettingsService(new LocaleService(), repo);

    await service.updateSettings('u1', { themeMode: 'light' });

    expect(spies.create).toHaveBeenCalledTimes(1);
    expect(spies.updateByUserId).toHaveBeenCalledWith('u1', {
      themeMode: 'light',
    });
  });

  it('设了文案目录里没有的语言直接拒绝，不落库', async () => {
    const { repo, spies } = makeRepo(row());
    const service = new SettingsService(new LocaleService(), repo);

    await expect(
      service.updateSettings('u1', { locale: 'fr_FR' }),
    ).rejects.toThrow('Unsupported locale: fr_FR');
    expect(spies.updateByUserId).not.toHaveBeenCalled();
  });

  it('库里存着不认识的语言时按默认语言回文案，并带上支持的语言清单', async () => {
    const { repo } = makeRepo(row({ locale: 'fr_FR' }));
    const service = new SettingsService(new LocaleService(), repo);

    const result = await service.getSettingsWithTranslations('u1');

    expect(result.locale).toBe('en_US');
    expect(result.locales).toEqual(['en_US', 'zh_CN']);
    expect(Object.keys(result.translations).length).toBeGreaterThan(0);
  });

  it('改动后发 settings.updated——按用户缓存的开关靠它失效', async () => {
    const { repo } = makeRepo(row());
    const service = new SettingsService(new LocaleService(), repo);
    const seen: string[] = [];
    const off = signals.on('settings.updated', ({ userId }) =>
      seen.push(userId),
    );

    await service.updateSettings('u1', { observabilityEnabled: false });
    off();

    expect(seen).toEqual(['u1']);
  });
});
