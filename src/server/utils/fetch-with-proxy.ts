import { ProxyAgent, fetch as undiciFetch } from 'undici';

// Node fetch（undici）无 Bun 式 proxy 选项——代理经 ProxyAgent dispatcher，首次用到才建。
let proxyDispatcher: ProxyAgent | undefined;
export const getProxyDispatcher = (proxy?: string) => {
  if (!proxy) return undefined;
  proxyDispatcher ??= new ProxyAgent(proxy);
  return proxyDispatcher;
};

// 走代理时必须用 undici 自己的 fetch：项目的 undici 8 与 Node 内置的 6 不同，外来 ProxyAgent 会被全局 fetch 拒收。
// zstd 解压要 Node 22.15 起（undici 8 会调），22.14 上是未捕获异常——请求头里排掉。
const ACCEPTED_ENCODINGS = 'gzip, deflate, br';

const proxiedFetch = async (
  url: string,
  init: RequestInit & { proxy: string },
): Promise<Response> =>
  (await undiciFetch(url, {
    ...init,
    headers: { 'accept-encoding': ACCEPTED_ENCODINGS, ...(init.headers ?? {}) },
    dispatcher: getProxyDispatcher(init.proxy),
  } as Parameters<typeof undiciFetch>[1])) as unknown as Response;

/** 带浏览器 UA 与可选代理的 GET；网页抓取与图片下载共用（WEB_FETCH_PROXY）。 */
export const fetchWithProxy = async (
  url: string,
  init: RequestInit & { proxy?: string } = {},
): Promise<Response> => {
  const headers = {
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/91.0.4472.124 Safari/537.36',
    ...(init.headers ?? {}),
  };
  if (init.proxy)
    return proxiedFetch(url, { ...init, headers, proxy: init.proxy });
  return fetch(url, { ...init, headers });
};
