/// <reference types="vite/client" />

// dayjs 各 locale 的声明随 dayjs 包加载才生效；服务端已不依赖 dayjs，这里显式引入供客户端的 locale 懒加载使用。
/// <reference types="dayjs" />

declare module 'katex/dist/contrib/copy-tex.mjs';

declare interface Window {
  __PREFETCHED_STATE__: any;
}

interface ImportMetaEnv {
  readonly PORT: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
