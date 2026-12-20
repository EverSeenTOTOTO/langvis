import { hydrateRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { App, prefetch } from './App';
import { createRoutes } from './routes';
import { createStore } from './store';

const container = document.getElementById('root');

const store = createStore();
const routes = createRoutes();

if (window.__PREFETCHED_STATE__) {
  // merge ssr prefetched data
  store.hydrate(window.__PREFETCHED_STATE__);
  delete window.__PREFETCHED_STATE__;
} else {
  // fallback to client prefetch
  prefetch({ routes, store, req: { originalUrl: window.location.pathname } });
}

void (async () => {
  await store.auth.getSession().catch(() => undefined);
  // 水合状态里没有文案包（SSR 没取到、或纯客户端启动）时补拉一次：登录了才拉。
  if (
    store.user.currentUser &&
    Object.keys(store.setting.translations).length === 0
  ) {
    await store.setting.fetchSettings().catch(() => undefined);
  }
})().finally(() => {
  hydrateRoot(
    container!,
    <BrowserRouter
      future={{
        v7_relativeSplatPath: true,
        v7_startTransition: true,
      }}
    >
      <App store={store} routes={routes} />
    </BrowserRouter>,
  );
});
