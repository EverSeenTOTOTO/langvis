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
  - `convgrp_` - conversation group
  - `req_` - request
  - `tc_` - tool call
- **Prefer application-layer timestamps over database-generated ones** (e.g., avoid `@CreateDateColumn`). Use `new Date()` in service layer to ensure consistent timezone handling across all timestamp fields.
- **Generation is a durable job** (no CQRS bus — controllers call application services directly): a job's state lives in the `jobs` table and only moves through guarded `UPDATE … WHERE status = …`; the event log is history and stays strictly turn-contiguous (queued messages enter the log only when their job is claimed); the Redis stream is a resumable view, never the source of truth. Input-shape validation belongs at the DTO/schema boundary; state-dependent invariants belong in the service method / repository guard. Invariants, flows and the fault-test map: [docs/job-spine.md](docs/job-spine.md).
- **Context is a read-time view of the event log** (one log, one projection — no separate in-run messages): `shared/context/view.ts` renders what the model sees (`system prefix ─ latest summary ─ pinned rows ─ rows ≥ cut ─ trailer`); the prefix holds only the system prompt — anything volatile (date, git summary, workspace root listing) rides in the trailer at the end, so the start of the prompt only ever grows and provider prefix caches stay valid; when the view crosses `context.threshold`, one `compact` summary row is appended (user asks kept verbatim, covered text archived to a file); tool output over `context.toolOutputCap` is offloaded at write time and replaced by a stub. The ReAct loop has exactly two seams — the view (`ctx.projector.project`) and the guards (`ctx.hooks.review`); add behaviour at a seam, not in the loop. Glossary, rules and contracts: [docs/context-compaction.md](docs/context-compaction.md).
- **Injection token naming encodes boundaries**: `@Inject(XxService)` (class token) = local collaboration — same-BC service or framework object, no boundary crossed. `@Inject(XX_PORT / XX_REPOSITORY / XX_FACTORY)` (SCREAMING symbol) = crossing an architecture boundary (BC edge or infra edge) via contract/port. Seeing a SCREAMING token means "the other side is behind a seam — check the contract before changing". Rules are machine-enforced by `.dependency-cruiser.cjs` (runs in `make lint`).

## Testing & Validation

- Run lint after code generation: `make lint`.
- After modifying entity definitions, verify with: `timeout 10 make dev`.
- **Assert outcomes/contracts, not call-recording.** A test asserts an observable result (return value, thrown error, HTTP status/body, emitted event) or a contract — the exact arguments that ARE the unit's promise (DTO shape, pagination defaults, status/error mapping). A bare `expect(x).toHaveBeenCalled()` with no arguments is filler: delete it; if nothing else is assertable, the test tests nothing. Don't append `toHaveBeenCalled()` after a result assertion that already implies the call.
- **No existence tests.** Skip `it('should be defined', ...)` for a unit constructed in `beforeEach` — every other test already proves construction. Cover behavior instead.
- **Coverage on demand.** `make test` runs the suite without coverage; use `make test-cover` only when you need coverage numbers. Don't re-add `--coverage` to the default `make test`.
