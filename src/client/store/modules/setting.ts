import { api, ApiRequest } from '@/client/decorator/api';
import { hydrate } from '@/client/decorator/hydrate';
import { store } from '@/client/decorator/store';
import i18next from 'i18next';
import { makeAutoObservable, reaction } from 'mobx';

export type ThemeMode = 'light' | 'dark';

/** 设置接口的响应形状（契约见 docs/specs/settings/tech.api.md）。 */
export interface SettingsResponse {
  themeMode: ThemeMode;
  locale: string;
  observabilityEnabled: boolean;
  translations: Record<string, string>;
  locales: string[];
}

// dayjs 的 locale 文件要静态 import 才能被打包；新语言不加这里也能用，只是日期格式化不本地化。
const DAYJS_LOCALES: Record<string, () => Promise<unknown>> = {
  en_US: () => import('dayjs/locale/en'),
  zh_CN: () => import('dayjs/locale/zh-cn'),
};

/** 语言的显示名由代码本身推出（Intl.DisplayNames），不另维护一张表；推不出就显示代码。 */
export const localeLabel = (code: string): string => {
  const tag = code.replace('_', '-');
  try {
    return new Intl.DisplayNames([tag], { type: 'language' }).of(tag) ?? code;
  } catch {
    return code;
  }
};

@store()
export class SettingStore {
  @hydrate()
  mode: ThemeMode = 'dark';

  @hydrate()
  lang: string = 'en_US';

  @hydrate()
  translations: Record<string, string> = {};

  /** 服务端文案目录里有的语言；下拉的选项从这来。 */
  @hydrate()
  locales: string[] = [];

  /** antd ConfigProvider locale — unused in the TUI (no DOM), kept as a stub. */
  locale: unknown = null;

  constructor() {
    makeAutoObservable(this);

    this.initI18n();

    reaction(
      () => [this.lang, this.translations] as const,
      () => {
        this.updateLocale(this.lang);
      },
    );
  }

  tr = (key: string, options?: Record<string, unknown>): string => {
    return i18next.t(key, { lng: this.lang, ...options });
  };

  private initI18n() {
    if (!i18next.isInitialized) {
      // 资源包全部来自服务端（updateLocale 按语言装），这里不预置任何语言。
      i18next.init({
        lng: this.lang,
        fallbackLng: 'en_US',
        debug: false,
        resources: {},
      });
    } else {
      i18next.addResourceBundle(this.lang, 'translation', this.translations);
    }
  }

  private updateLocale(lang: string) {
    // 先装文案再切语言：tr() 按 lng 同步取资源，SSR 的 renderToString 不等 changeLanguage。
    i18next.addResourceBundle(lang, 'translation', this.translations);
    void i18next.changeLanguage(lang);
    void DAYJS_LOCALES[lang]?.();
  }

  private applySettings(result: SettingsResponse) {
    this.mode = result.themeMode;
    this.lang = result.locale;
    this.translations = result.translations;
    this.locales = result.locales ?? [];
  }

  toggleMode() {
    this.mode = this.mode === 'light' ? 'dark' : 'light';
    this.updateSettings({ themeMode: this.mode }).catch(() => {});
  }

  setLang(lang: string) {
    this.lang = lang;
    this.updateSettings({ locale: lang }).catch(console.warn);
  }

  @api('/api/settings', { method: 'get' })
  async fetchSettings(
    _params?: unknown,
    req?: ApiRequest<{}>,
  ): Promise<SettingsResponse> {
    const result = (await req!.send()) as SettingsResponse;
    if (result) {
      this.applySettings(result);
    }
    return result;
  }

  @api('/api/settings', { method: 'put' })
  async updateSettings(
    _params: { themeMode?: ThemeMode; locale?: string },
    req?: ApiRequest<{ themeMode?: ThemeMode; locale?: string }>,
  ): Promise<SettingsResponse> {
    const result = (await req!.send()) as SettingsResponse;
    if (result) {
      this.applySettings(result);
    }
    return result;
  }
}
