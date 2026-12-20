import { readdir, readFile } from 'fs/promises';
import { join } from 'path';
import { isProd } from '@/server/utils/env';

const LOCALES_DIR = join(
  process.cwd(),
  isProd ? 'dist' : 'src',
  'server/locales',
);

/** 设了不认识的语言：库里存的或接口传的，文案目录里没有。控制器映射 400。 */
export class UnsupportedLocaleError extends Error {
  constructor(locale: string) {
    super(`Unsupported locale: ${locale}`);
    this.name = 'UnsupportedLocaleError';
  }
}

// 文案按目录组织：<locales>/<locale>/translation.json。支持哪些语言由目录决定，不另列清单。
export class LocaleService {
  private translations: Record<string, Record<string, string>> = {};
  private initialized = false;

  async initialize(): Promise<void> {
    if (this.initialized) return;

    const entries = await readdir(LOCALES_DIR, { withFileTypes: true }).catch(
      () => [],
    );
    await Promise.all(
      entries
        .filter(entry => entry.isDirectory())
        .map(async dir => {
          try {
            const content = await readFile(
              join(LOCALES_DIR, dir.name, 'translation.json'),
              'utf-8',
            );
            this.translations[dir.name] = JSON.parse(content);
          } catch {
            // 读不出或解析不了的目录不算支持：缺一份文案不该让整张清单失效
          }
        }),
    );

    this.initialized = true;
  }

  isSupported(locale: string): boolean {
    return locale in this.translations;
  }

  getTranslations(locale: string): Record<string, string> {
    return this.translations[locale] || {};
  }

  getSupportedLocales(): string[] {
    return Object.keys(this.translations).sort();
  }
}
