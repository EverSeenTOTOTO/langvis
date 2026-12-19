SHELL := /bin/bash

DIST ?= dist

# Use my forked version
.PHONY: better-auth-typeorm
better-auth-typeorm:
	@if [ ! -d third-party/better-auth-typeorm-pg/package/dist ]; then \
		echo "Building better-auth-typeorm-pg..." && \
		cd third-party/better-auth-typeorm-pg && \
		pnpm install && \
		cd package && \
		pnpm run build && \
		pnpm install && \
		echo "better-auth-typeorm-pg built successfully."; \
	else \
		echo "better-auth-typeorm-pg already built. Skipping build step."; \
	fi

.PHONY: prepare
prepare: better-auth-typeorm
	pnpm exec husky

.PHONY: lint
lint:
	pnpm exec tsc --noEmit
	pnpm exec eslint --fix .
	pnpm exec prettier --log-level silent -w .
	pnpm exec depcruise src --config .dependency-cruiser.cjs
	@echo -e '\033[1;32mNo lint errors found.'

.PHONY: clean
clean:
	-rm -r ${DIST}

# dev 链禁用 pnpm exec：pnpm 收到 SIGINT 会向 tsx 再转发一发，
# tsx watch 在 kill 飞行中收到第二发会直接 SIGKILL 子进程，graceful shutdown 即死。
.PHONY: dev
dev:
	NODE_ENV=development ./node_modules/.bin/tsx watch src/server/index.ts

.PHONY: build
build: clean
	pnpm exec vite build --mode production --config config/vite.prod.ts
	pnpm exec vite build --mode production --config config/vite.server.ts
	pnpm exec vite build --mode production --config config/vite.serverEntry.ts
	cp -r src/server/locales ${DIST}/server/locales
	mkdir -p ${DIST}/server/modules/agent/implementations/
	cp -r src/server/modules/agent/implementations/skills ${DIST}/server/modules/agent/implementations/skills

.PHONY: start
start: build
	NODE_ENV=production node ${DIST}/server.js

# 部署：先构建再拉起——reload 已注册的 ai，未注册则首次 start。
.PHONY: deploy
deploy: build
	NODE_ENV=production pm2 reload ai --update-env 2>/dev/null || NODE_ENV=production pm2 start ${DIST}/server.js --name ai

.PHONY: test
test:
	pnpm exec vitest run

# 覆盖率按需跑——默认 `make test` 不带 --coverage（见 CLAUDE.md）。
.PHONY: test-cover
test-cover:
	pnpm exec vitest run --coverage

.PHONY: typecheck
typecheck:
	pnpm exec tsc --noEmit

# 受控迁移——synchronize 已关闭，schema 变更走 migration 流程。
# generate 产出的文件须手动在 src/server/db-migrations/index.ts 注册。
.PHONY: migration-generate
migration-generate:
	NODE_ENV=development pnpm exec tsx ./node_modules/typeorm/cli.js migration:generate \
		src/server/db-migrations/$(name) \
		-d src/server/db-migrations/datasource.cli.ts

.PHONY: migration-run
migration-run:
	NODE_ENV=development pnpm exec tsx ./node_modules/typeorm/cli.js migration:run \
		-d src/server/db-migrations/datasource.cli.ts

.PHONY: migration-revert
migration-revert:
	NODE_ENV=development pnpm exec tsx ./node_modules/typeorm/cli.js migration:revert \
		-d src/server/db-migrations/datasource.cli.ts

# 本地基础设施:PG/Redis 在 TSS 上,经 ssh 隧道可达(端口转发在 ~/.ssh/config);隧道交给 pm2 常驻。
# 不用 ecosystem 文件:pm2 不认 .cjs 配置,会把它当脚本跑。参数只在 TSS 缺失时失败,网络抖动靠指数退避重连。
# 端口已被手起的 ssh 占着时 ExitOnForwardFailure 让它立刻退出——先停掉那个,再 pm2 restart tunnel。
.PHONY: tunnel
tunnel:
	@[ -n "$$TSS" ] || { echo "TSS 未导出(见 ~/.exports.local)"; exit 1; }
	@if pm2 describe tunnel >/dev/null 2>&1; then pm2 restart tunnel >/dev/null; else \
		pm2 start ssh --name tunnel --exp-backoff-restart-delay 100 -- \
			-q -NT -o BatchMode=yes -o ExitOnForwardFailure=yes \
			-o ServerAliveInterval=60 -o ServerAliveCountMax=3 "$$TSS" >/dev/null; \
	fi
	@pm2 save >/dev/null && echo "tunnel 已交给 pm2(pm2 save 完成;开机自启需一次性执行 pm2 startup)"

# 连库排查(默认只读;--rw 才允许写)。SQL 里的引号按 shell 规则转义。
.PHONY: sql sql-explain
sql:
	node scripts/sql.mjs -c "$(Q)"

sql-explain:
	node scripts/sql.mjs --explain -c "$(Q)"

# e2e：boot 真 server + DB（SSE/SSR/auth 全链路），仅本机开发环境跑。
.PHONY: test-e2e
test-e2e:
	pnpm exec vitest run --config vitest.e2e.config.ts

# 多实例:子进程起真实 server(需 PG+Redis),验证跨进程续传/看门狗;仅本机开发环境跑。
.PHONY: test-multi
test-multi:
	pnpm exec vitest run --config vitest.multi.config.ts
