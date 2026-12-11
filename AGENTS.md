<!-- BEGIN:nextjs-agent-rules -->

# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

# Engineering constitution

Many different models and sessions change this repository. These rules keep their work consistent. Read them before every change. `npm run arch:check` enforces the measurable ones (table in §6); review enforces the rest. When a rule and existing code disagree, the code is debt: do not copy it.

## 1. Layers

Dependencies point one way: **foundation → platform → domains → features → `src/app`**. A layer may import only from layers to its left.

| Layer | Contents |
|---|---|
| foundation | `src/lib/` `db`, `errors`, `http`, `i18n`, `crypto`, `concurrency`, `rate-limit`, `security`, plus utilities `config`, `logging`, `format`, `datetime`, `text`, `cache`, `sanitize`, `shell-quote`, `type-guards` |
| platform | `auth` (`rbac`, `team-scope`, sessions), `audit`, `job`, `workers`, `notification`, `settings`, `runtime-settings` |
| domains | business capabilities: `server`, `ssh`, `storage`, `files`, `command`, `ai`, `backup`, `sync`, `playbook`, `deployment`, … |
| features | shared UI and client hooks: `src/components`, `src/lib/hooks`, `src/lib/ui` |
| app | `src/app`: pages, route handlers, server actions |

- Foundation never imports platform or domain code. When a lower layer needs behaviour from a higher one, the higher layer passes a callback or registers a hook.
- `src/app` and `src/components` never import `@/lib/db`. They call a function in `src/lib/<domain>`, and persistence stays there.
- `src/lib` never imports `src/app` or `src/components`.
- Import another domain through its public module (`index.ts`, or `service.ts` until it has one), never its internals (`*-internals.ts`, workers, query helpers). Never add a mutual import between two domains; if you need one, move the shared part down a layer or invert it with a callback.

## 2. One way to do X

Search before you write a helper (`git grep -n "function <name>"`). If you find two implementations of the same thing, delete one.

| Need | Use | Not |
|---|---|---|
| API route handler | `withApiRoute(request, { permission, rateLimit, bodySchema, errorMessage }, handler)` from `@/lib/http/api-guard` | hand-rolled session, permission or try/catch code |
| Browser → JSON API | `api.get/post/put/patch/delete<T>()` from `@/lib/http/api-client` | `csrfFetch`; bare `fetch` for JSON APIs |
| Tenant scoping | `teamWhere(session)` / `rawTeamScope(session, column)` from `@/lib/auth/team-scope` and the domain's access helpers (e.g. `assertServerTeamAccess`) | hand-written `teamId` filters |
| Errors | `AppError` subclasses from `@/lib/errors` (`ValidationError`, `NotFoundError`, `ConflictError`, `ForbiddenError`, `BusinessError`, …), codes from `@/lib/http/api-error-codes`; branch on `instanceof` or `code` | `new Error("…")` checked with `error.message.includes("…")` |
| User-facing API text | `apiCopy("apiCopy.…")` from `@/lib/i18n/api-copy` | hard-coded English (`npm run api-copy:audit`) |
| Locks | `acquireAdvisoryLock` / `lockForTransaction` from `@/lib/concurrency/advisory-lock`; `FOR UPDATE` / `FOR SHARE` in the transaction that decides | in-process flags guarding cross-process work |
| Work under a job lease | `runWithLeaseHeartbeat` and `LeaseLostError` from `@/lib/job/heartbeat-runner` | local `isLeaseLostError` copies |
| Interval worker | `createSingletonIntervalWorker` from `@/lib/workers/singleton-interval-worker`, registered in `@/lib/workers/registry` | per-file `globalThis` state and `getWorkerState` copies |
| Bytes, dates, cookies | `formatBytes` (`@/lib/format/bytes`); `formatDateTime` / `formatTime` (`@/lib/datetime/format`); `readCookie`, or `readCookieFromHeader` for a raw `Cookie` header (`@/lib/http/request-cookie`) | local `formatBytes` / `formatSize` / `formatTime` / `readCookie` / `extractCookie` |
| Plain-object check | `isRecord` from `@/lib/type-guards` | local `isRecord` copies |
| UI mutation | a route handler called through `api.*` | new `'use server'` modules |
| Shared UI | primitives listed in `src/components/README.md` | one-off Tailwind (`ui-conventions.test.ts` rejects the common ones) |

Targets that do not exist yet. Build toward these and do not invent alternatives:

- **`defineJob` / `defineSweep`** in `src/lib/job`. The runner owns claiming, heartbeats, completion, pruning and lease loss. A worker supplies only its unit of work.
- **`StorageDriver`** interface with capability flags in `src/lib/storage/drivers/`. It is the only place allowed to compare driver names.
- **`ActionResult<T>`** with `ApiErrorCode` codes as the single result shape for mutations, replacing the `{ ok }`, `{ success }`, `{ error }` and `status: "error"` envelopes.
- **One settings registry** (`src/lib/settings`), with `runtime-settings` folded into it.

## 3. Never

- **Never name a test after a model, audit round, wave or shard** (`opus-…`, `xhigh-r3-…`, `fable-w2a-…`). Name it after the behaviour, next to the code: `src/lib/<domain>/__tests__/<behaviour>.test.ts`. An audit ID may go in the test title: `it("[S3-P1-01] rejects …")`.
- **Never put audit IDs (`TR-012`, `S3-P1-01`, `A4-24`, `R31`) or model names in code comments.** A comment says why the code is the way it is. History goes in the commit message, e.g. a `Refs: S3-P1-01` trailer.
- **Never add a compatibility shim, fallback or legacy alias without a removal date:** `// compat(remove by 2027-03-31): <why>`. Undated shims are deleted on sight.
- **Never patch both copies of an inconsistency.** Delete one copy and route its callers to the other.
- **Never raise a ratchet baseline** (`scripts/arch-check-baseline.json`, `docs/api-copy-audit-baseline.json`) to get a change through. Raising one needs owner sign-off.
- **Never compare storage driver names** (`node.driver === "SFTP"`) in new code outside `src/lib/storage/drivers/`.
- **Never edit generated snapshots by hand** (`docs/route-catalog.json`, `docs/accessibility-audit.json`, README metrics). Regenerate them.
- **Never add audit or review reports to `docs/`.** Put decisions in commit messages and keep long reports outside the repository.

## 4. Size and change budgets

- New files: **at most 400 lines**. Files already over 500 lines may only shrink.
- **One domain or one mechanism per commit.** A commit that touches three or more domains says why in its message.
- **Bug fixes are production-LOC neutral or negative.** Fix by deleting the duplicate or the special case, not by adding another branch.
- **No "wave" or "round" commits** that bundle unrelated findings across dozens of files. Commit one finding or one module at a time and list finding IDs in a `Refs:` trailer.
- **Split a file as a pure move first** (same behaviour, same tests), and change behaviour in a later commit. Split by responsibility, not by line count. Do not add `export *` barrels that exist only to shorten a file.

## 5. Golden examples

- **Thin route handler:** `src/app/api/servers/[id]/sftp/list/route.ts`. It calls `withApiRoute` (permission, rate limit, schema, localized error), checks team access, takes a lock and makes one call into `src/lib`.
- **Documented contract that a test enforces:** `src/components/README.md` says what to use and `src/components/__tests__/ui-conventions.test.ts` rejects the alternatives. Backend rules follow the same model: this file says what to do and `npm run arch:check` enforces it.
- **Domain invariants:** `src/lib/storage/DOMAIN.md`, `src/lib/command/DOMAIN.md`, `src/lib/ai/DOMAIN.md`. Read the domain's file before changing the domain, and update it in the same commit when an invariant changes.
- **Ratcheted debt:** `scripts/audit-api-copy.ts` with `docs/api-copy-audit-baseline.json`, and `scripts/arch-check.ts` with `scripts/arch-check-baseline.json`.

## 6. Architecture ratchet (`npm run arch:check`)

Each metric may only go down. When `arch:check` fails, find its metric here.

| Metric | Rule | How to fix a failure |
|---|---|---|
| `cycles.largestScc`, `cycles.cyclicDomains`, `cycles.mutualPairs` | `src/lib` domains form no new cycles | Remove the new import. Move the shared code down a layer or invert the dependency with a callback. |
| `layers.foundationBackEdges` | Foundation imports nothing above it (§1) | Pass the dependency in from the caller. |
| `layers.appImportsDb` | `src/app` and `src/components` never touch `@/lib/db` | Move the query into a `src/lib/<domain>` function. |
| `layers.libImportsUi` | `src/lib` never imports `src/app` or `src/components` | Move the shared code into `src/lib`. |
| `hygiene.auditNamedTests` | Tests are named after behaviour | Rename the file (§3). |
| `hygiene.auditComments` | No audit IDs or model names in comments | Delete the ID and keep the reason; put the ID in the commit trailer. |
| `size.oversizedFiles` | Files over 500 lines only shrink | Split by responsibility, as a pure move first (§4). |
| `dup.helperDefinitions` | One definition per helper | Import the canonical helper (§2). |
| `legacy.storageDriverBranches` | Driver names are compared only in `storage/drivers/` | Use a driver capability. |
| `legacy.csrfFetchUses` | Browser HTTP goes through `api.*` | Call `api.*`. |
| `legacy.errorMessageMatching` | Errors are matched by type or code | Throw and check a typed error. |
| `legacy.useServerModules` | Mutations are route handlers | Add a route handler and call it with `api.*`. |

An improvement also fails `arch:check` until it is recorded. Run `npm run arch:check:baseline` and commit the updated baseline in the same commit. `npm run arch:check -- --verbose` lists the files behind every number.

## CI & Local Verification (Mandatory for All Agents)

- **Remote GitHub Actions CI (`.github/workflows/ci.yml`) is manual-only (`workflow_dispatch`).** Pushing commits or opening PRs will **not** trigger remote CI automatically.
- **Do NOT wait for or watch remote CI** (do not `watch_pull_request` waiting for automatic checks, and do not trigger `gh workflow run ci.yml` unless the user explicitly asks).
- **Run all verification locally before committing/merging:**
  - Fast gate (typecheck + lint + architecture ratchet + RBAC/i18n/copy/docs audits + unit tests): `npm run ci:local`
  - Architecture ratchet alone (~10 s): `npm run arch:check`. Every metric in `scripts/arch-check-baseline.json` may only go down. A regression fails; so does an unrecorded improvement — run `npm run arch:check:baseline` and commit the baseline in the same commit. Never raise the baseline to get a change through (`--allow-regression` needs owner sign-off).
  - Full gate (+ coverage + Next.js build + runtime bundle): `npm run ci:local:full`
  - Faster local Vitest concurrency (default `vitest.config.ts` caps `maxWorkers: 2` for 2-vCPU runners): `npx vitest run --maxWorkers=8` (or with `--coverage`)
  - PostgreSQL integration tests (against a dedicated disposable `*_test` DB): set `TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/vcontrolhub_test` and run `npm run ci:local` (or `RUN_DATABASE_INTEGRATION_TESTS=1 npx vitest run integration --maxWorkers=1 --no-file-parallelism`)
  - Targeted E2E (Chromium only, against a disposable `*_test` DB): `npx playwright test <spec> --project=chromium`
- On Windows dev machines where `node`, `bash`, or `pg_ctl` are not on the default `PATH`, prepend the local toolchain paths (e.g. `E:\platform\node-v22.23.2-win-x64;C:\Program Files\Git\bin;E:\platform\pgsql\bin`) before running commands.

See [docs/ci-gates.md](docs/ci-gates.md) for local gates, branch protection, and CI footguns.
