import { createCache, extractStyle } from '@ant-design/cssinjs';
import { enableStaticRendering } from 'mobx-react-lite';
import ReactDOMServer from 'react-dom/server';
import { StaticRouter } from 'react-router-dom/server';
import serializeJavascript from 'serialize-javascript';
import { App, RenderContext, prefetch } from './App';
import { createRoutes } from './routes';
import { createStore } from './store';
import { getPrefetchPath, serverFetch } from './decorator/api';
import { isEmpty } from 'lodash-es';

enableStaticRendering(true);

// see index.html
const APP_HTML = '<!--app-html-->';
const APP_STATE = '<!--app-state-->';
const APP_STYLE = '<!--app-style-->';
const APP_THEME = '<!--app-theme-->';

const serialize = (state: Record<string, unknown> | undefined) =>
  `<script>;window.__PREFETCHED_STATE__=${serializeJavascript(state)};</script>`;

const styleCache = createCache();

export async function render(context: RenderContext) {
  const ctx = context as Required<RenderContext>;
  const { req } = ctx;

  const store = createStore();
  const routes = createRoutes();
  ctx.store = store;
  ctx.routes = routes;

  // SSR bundle 与 server bundle 模块态隔离——session 由 ssr.ts（server 侧）进程内解析，
  // 经 RenderContext.user 跨 bundle 传入，避免 createAuthClient 的 HTTP 自往返。
  if (ctx.user) store.user.currentUser = ctx.user;

  if (!isEmpty(req.cookies)) {
    // Initialize fetch-cookie instance before setting cookies
    await serverFetch.init();

    // Set each cookie individually with Path=/ to ensure they're available for all API paths
    const rootUrl = getPrefetchPath('/');
    const cookieJar = serverFetch.cookieJar!;
    for (const [key, value] of Object.entries(req.cookies)) {
      await cookieJar.setCookie(`${key}=${value}; Path=/`, rootUrl, {
        ignoreError: false,
      });
    }
  }

  // 偏好跟账户走：登录了就取一次，首屏的主题与文案才是用户自己的，而不是 store 的初始值。
  if (ctx.user) {
    await store.setting.fetchSettings().catch(e => req.log.error(e));
  }

  const success = await prefetch(ctx).catch(e => {
    req.log.error(e);

    return false;
  });

  const html = ReactDOMServer.renderToString(
    <StaticRouter location={req.originalUrl}>
      <App store={store} routes={routes} />
    </StaticRouter>,
  );

  const styleText = extractStyle(styleCache);
  // state avaliable now
  const state = success ? store.dehydra() : undefined;

  ctx.html = ctx.template
    .replace(APP_HTML, html)
    .replace(APP_STYLE, styleText)
    .replace(APP_STATE, serialize(state))
    .replace(APP_THEME, store.setting.mode);

  return ctx;
}
