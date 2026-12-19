import { execSync } from 'node:child_process';
import { defineConfig } from 'vite';
import pkg from '../package.json';
import { paths } from './vite.common';

// 服务版本 = 代码提交号，构建时注入（运行记录按它分组）；拿不到就是 dev。
const gitSha = (() => {
  try {
    return execSync('git rev-parse --short HEAD').toString().trim();
  } catch {
    return 'dev';
  }
})();

// use vite as cjs bundler
export default defineConfig(() => ({
  define: { __LANGVIS_GIT_SHA__: JSON.stringify(gitSha) },
  resolve: {
    alias: {
      '@': paths.src,
    },
  },
  build: {
    ssr: true,
    sourcemap: false,
    emptyOutDir: false,
    rollupOptions: {
      input: {
        server: paths.server,
      },
      output: {
        dir: paths.dist,
        preserveModules: true,
        preserveModulesRoot: 'src',
        entryFileNames: '[name].js',
        chunkFileNames: '[name].js',
      },
    },
  },
  ssr: {
    external: Object.keys(pkg.dependencies),
  },
}));
