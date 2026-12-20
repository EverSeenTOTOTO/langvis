# Project: langvis

## Toolchain

| Purpose         | Tool     | Notes                                          |
| --------------- | -------- | ---------------------------------------------- |
| Runtime         | `node`   | >=22 required (`engines` in package.json)      |
| Package Manager | `pnpm`   | Dependency management                          |
| Dev Framework   | `vite`   | Development server & build                     |
| Dev Watch       | `tsx`    | `make dev` = `tsx watch` (TS + tsconfig paths) |
| Build System    | `make`   | Use instead of npm scripts                     |
| Test Framework  | `vitest` | Run specific tests: `pnpm exec vitest run`     |

## Shell

The user's shell aliases `rm`/`mv`/`cp`/`ln` with `-i` (interactive confirm) via `~/.alias`. In a non-interactive Claude shell these prompt for input and then hang or no-op (the file is **not** removed). Always pass `-f` for destructive ops (e.g. `rm -f <path>`) or bypass the alias with the absolute binary (e.g. `/usr/bin/rm`). Don't rely on the plain `rm`/`mv` form — it has bitten merges before.

## Local Infrastructure

- **PG and Redis run on the TSS server**, reachable only through an ssh tunnel (`LocalForward 5432/6379` sit in `~/.ssh/config`; `$TSS` is exported by `~/.exports.local`). The tunnel is a pm2 process named `tunnel`: `make tunnel` starts or restarts it and runs `pm2 save`; `pm2 logs tunnel` when it misbehaves. Never hand-start `ssh -L` as well — the second listener makes the pm2 one exit at once (`ExitOnForwardFailure`).
- **One database per environment**: local dev/e2e use `langvis_dev`, the server uses `langvis`. Pointing local `.env*` at the server's database makes the instances claim each other's jobs — `findClaimable` scans the whole `jobs` table.
- **SQL troubleshooting without psql**: `make sql Q="select …"` (read-only by default, `--rw` opts into writes) and `make sql-explain Q="…"` for `EXPLAIN ANALYZE`. The script (`scripts/sql.mjs`) picks the env file exactly like `load-env.ts` and says so when the tunnel is down.

## Code Style

- **Template Strings**: Always use backticks for multi-line strings or interpolation, never `+` concatenation.
- **Comments**: Avoid useless comments, keep code clean and self-documenting.
- **CSS Layout**: Use flexbox or grid. Never use `float` for layout.
- **CSS Specificity**: Avoid `!important` unless overriding uncontrollable third-party styles.

## Architecture

- **API Layer**: Declare API calls in store modules first, then consume in components.
- **Async State**: Use `useAsyncFn` from `react-use`. Never use raw `fetch` or manual `useState` for loading states.
- **ID Generation**: Always use `generateId(prefix)` from `@/shared/utils`. Common prefixes:
  - `conv_` - conversation
  - `evt_` - conversation event (a turn's anchor is its `user_input` event id)
  - `job_` - generation job
  - `req_` - request
  - `tc_` - tool call
- **Prefer application-layer timestamps over database-generated ones** (e.g., avoid `@CreateDateColumn`). Use `new Date()` in service layer to ensure consistent timezone handling across all timestamp fields.
- **Generation is a durable job** (no CQRS bus — controllers call application services directly): a job's state lives in the `jobs` table and only moves through guarded `UPDATE … WHERE status = …`; the event log is history and stays strictly turn-contiguous (queued messages enter the log only when their job is claimed); the Redis stream is a resumable view, never the source of truth. Input-shape validation belongs at the DTO/schema boundary; state-dependent invariants belong in the service method / repository guard. Invariants, flows and the fault-test map: [docs/specs/jobs/tech.md](docs/specs/jobs/tech.md).
- **Context is a read-time view of the event log** (one log, one projection — no separate in-run messages): `shared/context/view.ts` renders what the model sees (`[rules, fixed] prefix ─ latest summary ─ older turns ─ kept zone ─ last two turns ─ trailer`); the two prefix messages are stable within a conversation and anything volatile (date, git summary, workspace root listing) rides in the trailer at the end, so the start of the prompt only ever grows and provider prefix caches stay valid; when the view crosses the window-derived threshold, one `compact` summary row is appended (user asks kept verbatim plus code-written resource list and execution ledger; covered text archived to a file); tool output over the derived cap is offloaded at write time and replaced by a stub. Every limit (threshold, keep window, kept zone, tool-output cap, summary caps, snapshot length, ledger caps, cooldown) derives from the model's context window in one place — `shared/context/budget.ts` (`contextBudget`) — so users configure nothing; `context.threshold` / `context.toolOutputCap` remain optional overrides. The ReAct loop has exactly two seams — the view (`ctx.projector.project`) and the guards (`ctx.hooks.review`); add behaviour at a seam, not in the loop. Glossary, rules and contracts: [docs/specs/context/tech.md](docs/specs/context/tech.md).
- **Tools and skills are preset-driven** (no hardcoded inline list): every tool declares `kind: 'read' | 'write'` and a `group`; the conversation's `tools.preset` maps groups to `inline` / `listed` / `off` (`src/shared/constants/tool-presets.ts`), and `AgentService.prefix()` renders `[rules, fixed]` as two system messages — the fixed one holds inline schemas, a one-line catalog and inline skill bodies, and never changes within a conversation. Lazy loading goes through the single `load` tool: it appends a `resource { handle }` log row (handle only, no body) and the view keeps loaded bodies verbatim in a budgeted **kept zone** placed between older turns and the last two turns. Control tools (`response_user`, `ask_user`, `load`, `call_subagents`) must be the only call in a response; consecutive read tools run concurrently, writes are barriers. Every tool output goes through `ToolOutputPipeline` (observe → digest → report). Sub-agents escalate questions and approvals straight to the user (`父调用#子run` request ids). Rules and glossary: [docs/specs/tools/tech.md](docs/specs/tools/tech.md).
- **Injection token naming encodes boundaries**: `@Inject(XxService)` (class token) = local collaboration — same-BC service or framework object, no boundary crossed. `@Inject(XX_PORT / XX_REPOSITORY / XX_FACTORY)` (SCREAMING symbol) = crossing an architecture boundary (BC edge or infra edge) via contract/port. Seeing a SCREAMING token means "the other side is behind a seam — check the contract before changing". Rules are machine-enforced by `.dependency-cruiser.cjs` (runs in `make lint`).

## Design docs

- **Specs and designs live under `docs/specs/<feature>/`.** `spec.md` is the baseline — what the system does for whom, in product language, never a changelog — and `tech.md` (plus `tech.api.md` for HTTP contracts, `tech.frontend.md` for the client) is the baseline design. A change is `changes/<yyyy-mm-dd>-<slug>.spec.md` + `.tech.md`, written as the post-change full text of what it touches, with an appendix 「对基线的影响」 that `/archive` executes; absorbed changes move to `archive/`. No index and no status field — the directory says where a change is. Flow, gates and templates: the `spec` / `tech` / `code-review` / `archive` skills.
- **The CLI (fork repo `langvis-cli`) is documented here too, never in the fork.** Two features: `cli-bridge/` (the terminal as a product surface, the bridge `packages/core-shell/src/langvis/` that is the only place the terminal talks to the server, plus the upstream patch-face and used/unused inventory) and `terminal/` (the server-side PTY hosting behind `/terminal`). A change to the fork's code still gets its spec under this tree.
- **Sequence diagrams** (`tech.md` §5) — every arrow must be a call or message that really happens:
  - External parties only reach the boundary: the CLI's request hits the controller, the controller checks ownership, only then the application service; no "CLI calls application class" arrow. Auth is done by the global `AuthGuard` — one line when it is not the diagram's subject. The one exception is SSE: after `activate` passes the controller, the response object goes to the stream endpoint, which writes frames directly.
  - Solid arrows are calls and returns (`->>` / `-->>`), open arrows are async (`-)`): event emission or notification; the channel is in the label. 「经会话通道」 is `JobChannels` (in-memory on one instance, Redis pub/sub across instances).
  - The runner drives the engine by pulling: `launch` only hands back a generator, `JobRunner` keeps pulling with `for await`, and the engine runs to its next emission only when pulled. Every "pull next event → emit" is a request/return pair; a diagram that shows the runner handling an event must show the pull that follows, or the control flow is broken. A dashed arrow labelled 「经 AgentRunExecutor 透传」 means the event appears in the stream for the runner to pull — not a callback.
  - Events reach the terminal in three hops: engine → `JobRunner` (persists or streams) → SSE blocking read → CLI. A `JobRunner` labelled 「→ 作业流 → SSE → CLI」 is the real consumer with the next two hops in its name.
  - Service internals are not expanded layer by layer: controller → service → repository → Postgres is one line, 「服务 → Postgres」.

## Testing & Validation

- Run lint after code generation: `make lint`.
- After modifying entity definitions, verify with: `timeout 10 make dev`.
- **Assert outcomes/contracts, not call-recording.** A test asserts an observable result (return value, thrown error, HTTP status/body, emitted event) or a contract — the exact arguments that ARE the unit's promise (DTO shape, pagination defaults, status/error mapping). A bare `expect(x).toHaveBeenCalled()` with no arguments is filler: delete it; if nothing else is assertable, the test tests nothing. Don't append `toHaveBeenCalled()` after a result assertion that already implies the call.
- **No existence tests.** Skip `it('should be defined', ...)` for a unit constructed in `beforeEach` — every other test already proves construction. Cover behavior instead.
- **Coverage on demand.** `make test` runs the suite without coverage; use `make test-cover` only when you need coverage numbers. Don't re-add `--coverage` to the default `make test`.
