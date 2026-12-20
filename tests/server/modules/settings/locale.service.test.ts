import { describe, expect, it } from 'vitest';
import { LocaleService } from '@/server/modules/settings/infrastructure/locale.service';

// 支持哪些语言由 src/server/locales 下的目录决定；测试跑在仓库根，读的是真目录。
describe('LocaleService', () => {
  it('从文案目录推出支持的语言，并装下每种语言的文案', async () => {
    const service = new LocaleService();
    await service.initialize();

    expect(service.getSupportedLocales()).toEqual(['en_US', 'zh_CN']);
    expect(
      Object.keys(service.getTranslations('en_US')).length,
    ).toBeGreaterThan(0);
    expect(service.getTranslations('zh_CN')['Terminal']).toBe('终端');
    expect(service.isSupported('zh_CN')).toBe(true);
  });

  it('不认识的语言不算支持，文案为空', async () => {
    const service = new LocaleService();
    await service.initialize();

    expect(service.isSupported('fr_FR')).toBe(false);
    expect(service.getTranslations('fr_FR')).toEqual({});
  });
});
