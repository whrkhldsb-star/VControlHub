<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

# Engineering constitution

Many different models and sessions change this repository. These rules keep their work consistent. Read them before every change. ESLint and `npm run arch:check` enforce the measurable ones (§6); review enforces the rest. When a rule and existing code disagree, the code is debt: do not copy it.

## 1. Layers

Dependencies point one way: **foundation → platform → domains → composition → features → `src/app`**. A layer may import only from layers to its left.

| Layer | Contents |
|---|---|
| foundation | `src/lib/` `db`, `errors`, `http`, `i18n`, `crypto`, `concurrency`, `rate-limit`, `security`, plus utilities `config`, `logging`, `format`, `datetime`, `text`, `cache`, `sanitize`, `shell-quote`, `type-guards` |
| platform | `auth` (`rbac`, `team-scope`, sessions), `audit`, `job`, `workers`, `notification`, `settings` |
| domains | business capabilities: `server`, `ssh`, `storage`, `files`, `command`, `ai`, `backup`, `sync`, `playbook`, `deployment`, … |
| composition | `src/lib/composition/`: process wiring above domains. `worker-registry.ts` registers domain workers; `maintenance-worker.ts` coordinates cross-domain cleanup. |
| features | shared UI and client hooks: `src/components`, `src/lib/hooks`, `src/lib/ui` |
| app | `src/app`: pages, route handlers, server actions |

- Foundation imports only foundation; platform imports only foundation and platform. Neither imports composition. Keep worker primitives in `src/lib/workers` and job mechanics in `src/lib/job`. Wire domain implementations into them from composition via callbacks or registration.
- `src/app` and `src/components` never import `@/lib/db` or `@prisma/client` (including types). Call a domain function and expose a DTO. Keep the `prisma` client private to persistence code.
- `src/lib` never imports `src/app` or `src/components`.
- Import another domain through its public module (`index.ts`, or `service.ts` until it has one), never its internals (`*-internals.ts`, workers, query helpers). Never add a mutual import between two domains; if you need one, move the shared part down a layer or invert it with a callback.
- Explicitly name exports on domain public `index.ts` modules and put browser-safe types and utilities in separate modules so client imports cannot pull in server code. Restrict `import "server-only";` to Next-facing modules only (never add it to modules loaded by standalone esbuild runtimes `dist/worker.js` or `dist/ssh-ws-proxy.js`, where `--packages=external` cannot resolve `server-only`).

## 2. One way to do X

Search before you write a helper (`git grep -n "function <name>"`). If you find two implementations of the same thing, delete one.

| Need | Use | Not |
|---|---|---|
| API route handler | `withApiRoute(request, { permission, rateLimit, bodySchema, errorMessage }, handler)` from `@/lib/auth/api-guard`, in every exported method: `route:verify` refuses a method with no guard or reviewed exemption even when its siblings are guarded | hand-rolled session, permission or try/catch code |
| JSON response from a route | `jsonResponse(dto)` from `@/lib/http/json-response`, which checks the DTO is JSON-safe | new `NextResponse.json` / `Response.json` calls |
| Browser → JSON API | `api.get/post/put/patch/delete<T>()` from `@/lib/http/api-client` | `csrfFetch`; bare `fetch` for JSON APIs |
| Loading data in a page or component | `useApiResource` from `@/lib/hooks/use-api-resource` for keyed reads, `useResourcePolling` from `@/lib/http/use-resource-polling` for polling, or the shared team and user directory hooks | a hand-written `useEffect` that calls `api.get` |
| Tenant scoping | `activeCustomerTeamWhere(session)` / `rawActiveCustomerScope(session, column)` from `@/lib/auth/team-scope` on reads and deciding writes, plus domain access helpers (e.g. `assertServerTeamAccess`) | hand-written `teamId` filters or the audit-only `teamWhere` / `rawTeamScope` |
| Errors | `AppError` subclasses from `@/lib/errors` (`ValidationError`, `NotFoundError`, `ConflictError`, `ForbiddenError`, `BusinessError`, …), codes from `@/lib/errors/api-error-codes`; branch on `instanceof` or `code` | `new Error("…")` checked with `error.message.includes("…")` |
| User-facing API text | `apiCopy("apiCopy.…")` from `@/lib/i18n/api-copy` | hard-coded English (`npm run api-copy:audit`) |
| Locks | `acquireAdvisoryLock` / `lockForTransaction` from `@/lib/concurrency/advisory-lock`; `FOR UPDATE` / `FOR SHARE` in the transaction that decides | in-process flags guarding cross-process work |
| Work under a job lease | `runWithLeaseHeartbeat` and `LeaseLostError` from `@/lib/job/heartbeat-runner` | local `isLeaseLostError` copies |
| Interval worker | `createSingletonIntervalWorker` from `@/lib/workers/singleton-interval-worker`, registered in `@/lib/composition/worker-registry` | per-file `globalThis` state and `getWorkerState` copies |
| Job or sweep worker | `defineJob` / `defineSweep` from `@/lib/job/runner`: the runner owns claiming, heartbeats, completion, pruning and lease loss; a worker supplies only its unit of work | hand-written claim, heartbeat and completion loops |
| Storage driver behaviour | the `StorageDriver` interface and its capability flags in `src/lib/storage/drivers/`, the only place that compares driver names | `node.driver === "SFTP"` branches |
| Platform settings and runtime controls | the settings registry in `src/lib/settings` (`schema.ts`, `runtime-definitions.ts`): default, limits and the sentence of a refusal | a second key list, limit, store or cache for settings; new process state (locks, receipts, markers) in the `settings` table |
| Sign-in cookies | `readPrefixedCookie` from `@/lib/auth/cookie-prefix`, the writers in `@/lib/auth/login-cookies` | cookie names or attributes in a route |
| A sentence stored by background work | `encodeStructuredMessage({ code, params })` from `@/lib/i18n/structured-message`, shown in the reader's language | English text, and a pattern that recognises it later (`stored-sentences.ts`, `domain-labels.ts`, `request-title.ts` only shrink) |
| Release database migration | `node scripts/release-migrate.mjs` in Docker and every installer: reviewed-migration preflight, `prisma migrate deploy` and seed under one bounded advisory lock. A new table gets its foreign keys: a migration the preflight does not know by itself is reviewed with `npm run prisma:approve`, never shaped to pass unreviewed | calling `prisma migrate deploy`, the seed or a backfill directly from a deploy script |
| Bytes, dates, cookies | `formatBytes` (`@/lib/format/bytes`); `formatDateTime` / `formatTime` (`@/lib/datetime/format`); `readCookie`, or `readCookieFromHeader` for a raw `Cookie` header (`@/lib/http/request-cookie`) | local `formatBytes` / `formatSize` / `formatTime` / `readCookie` / `extractCookie` |
| Plain-object check | `isRecord` from `@/lib/type-guards` | local `isRecord` copies |
| UI mutation | a route handler called through `api.*` | new `'use server'` modules |
| Shared UI | primitives listed in `src/components/README.md` | one-off Tailwind (`ui-conventions.test.ts` rejects the common ones) |

Expected failures inside the process are `AppError`s too; there is no second result type. A route whose wire body differs from the API error envelope catches only its domain's own error class and maps it there (`DownloadOutcomeError` in `src/app/api/downloads/result.ts`); every other error reaches `withApiRoute`. Keep HTTP wire envelopes unchanged, including the `error` mirror in `ApiErrorBody`.

## 3. Never

- **Never name a test after a model, audit round, wave or shard** (`opus-…`, `xhigh-r3-…`, `fable-w2a-…`). Name it after the behaviour, next to the code: `src/lib/<domain>/__tests__/<behaviour>.test.ts`. An audit ID may go in the test title: `it("[S3-P1-01] rejects …")`.
- **Never put audit IDs (`TR-012`, `S3-P1-01`, `A4-24`, `R31`) or model names in code comments.** A comment says why the code is the way it is. History goes in the commit message, e.g. a `Refs: S3-P1-01` trailer.
- **Never add a compatibility shim, fallback or legacy alias without a removal date:** `// compat(remove by 2027-03-31): <why>`. Undated shims are deleted on sight.
- **Never patch both copies of an inconsistency.** Delete one copy and route its callers to the other.
- **Never raise a ratchet baseline** (`scripts/arch-check-baseline.json`, `docs/api-copy-audit-baseline.json`) to get a change through. Raising one needs owner sign-off.
- **Never compare storage driver names** (`node.driver === "SFTP"`) in new code outside `src/lib/storage/drivers/`.
- **Never edit generated files by hand** (`src/generated/*`, `src/lib/i18n/catalogs/*`, `docs/*.json`, `docs/*.html`, the numbers in the README, `scripts/arch-check-baseline.json`). `npm run gen` writes all of them anew; they belong to the commit that changed their source.
- **Never add audit or review reports to `docs/`.** Put decisions in commit messages and keep long reports outside the repository.

## 4. Size and change budgets

- New code goes in files of **at most 400 lines**. Existing files over 500 lines may only shrink. A responsibility split can leave an oversized module at a new path only if the **sum of LOC in files over 500 lines strictly decreases** and no surviving oversized file grows. For example, splitting 1,500 lines into 600, 450 and 400 leaves a 600-line budget. Review verifies the move; the ratchet checks the numbers.
- **One domain or one mechanism per commit.** A commit that touches three or more domains says why in its message.
- **Prefer LOC-neutral or negative bug fixes.** Fix inconsistencies by deleting the duplicate or special case rather than adding branches; narrowly justified correctness, concurrency, or recovery fixes may add code when backed by behavioral tests and explicit review.
- **No "wave" or "round" commits** that bundle unrelated findings across dozens of files. Commit one finding or one module at a time and list finding IDs in a `Refs:` trailer.
- **Split a file as a pure move first** (same behaviour, same tests), and change behaviour in a later commit. Split by responsibility, not by line count. Do not add `export *` barrels that exist only to shorten a file.

## 5. Golden examples

- **Thin route handler:** `src/app/api/servers/[id]/sftp/list/route.ts`. It calls `withApiRoute` (permission, rate limit, schema, localized error), checks team access, takes a lock and makes one call into `src/lib`.
- **Documented contract that a test enforces:** `src/components/README.md` says what to use and `src/components/__tests__/ui-conventions.test.ts` rejects the alternatives. Backend rules follow the same model: this file says what to do and `npm run arch:check` enforces it.
- **Domain invariants:** `src/lib/storage/DOMAIN.md`, `src/lib/command/DOMAIN.md`, `src/lib/ai/DOMAIN.md`, `src/lib/job/DOMAIN.md`, `src/lib/settings/DOMAIN.md`, `src/lib/auth/DOMAIN.md`, `src/lib/backup/DOMAIN.md`, `src/lib/server/DOMAIN.md`. Read the domain's file before changing the domain, and update it in the same commit when an invariant changes.
- **Ratcheted debt:** `scripts/audit-api-copy.ts` with `docs/api-copy-audit-baseline.json`, and `scripts/arch-check.ts` with `scripts/arch-check-baseline.json`.

## 6. What is checked, and where

**ESLint** holds what one file shows by itself (`eslint.config.mjs`): who may import whom (§1, also with dots and inside a function), `*-internals` of another domain, copies of the shared helpers and errors recognised by name or text (§2), `'use server'`, storage drivers compared by name, `export *` in `src/lib`, answers of a route that go around `jsonResponse`, a promise the server's code neither waits for nor marks with `void`, and names a plain script uses that nobody defined. Each refusal says what to use instead. An exception stands on the line it is for: `// eslint-disable-next-line <rule> -- <why>`. `scripts/__tests__/lint-rules.test.ts` breaks each rule once.

**The ratchet** (`npm run arch:check`) holds what needs the whole graph or a count. Each budget may only go down. For `size.oversizedFiles`, the table reports file count but gates total oversized LOC and each existing file's cap (§4). When `arch:check` fails, find its metric here.

| Metric | Rule | How to fix a failure |
|---|---|---|
| `cycles.largestScc`, `cycles.cyclicDomains`, `cycles.mutualPairs` | `src/lib` domains form no new cycles | Remove the new import. Move the shared code down a layer or invert the dependency with a callback. |
| `cycles.staticRuntimeFileCycles`, `cycles.dynamicRuntimeFileCycles` | No new sets of `src/lib` files in static or dynamic runtime cycles, even within one domain | Extract shared code or use `import type` for type dependencies. |
| `layers.foundationBackEdges` | Foundation imports nothing above it (§1) | Pass the dependency in from the caller. |
| `layers.platformBackEdges` | Platform imports only foundation and platform modules; both back-edge metrics cap the importing files per edge | Move domain wiring into `src/lib/composition/` or inject a callback. |
| `layers.privateDomainImports` | Production callers outside a domain use its public entries in `scripts/arch/entries.ts`. Each caller and private target pair has its own cap. | Import what the domain lists there (for storage: server operations from `@/lib/storage`, browser-safe helpers and types from `@/lib/storage/client`). A module joins the list when another domain needs it for good, not to pass the check. |
| `layers.unusedDomainEntries` | Each declared entry must exist and have a production caller outside its domain. | Correct the entry path or remove the declaration when the last external caller goes away. |
| `layers.libReexportsPrisma` | No `src/lib` module outside `db` re-exports `prisma` | Export the operation, keeping the client private. |
| `layers.crossPageImports` | What a second page folder of `src/app` needs lives in `src/components/<area>/` (`src/components/README.md`), not in the folder of another page; each importing file and the folder it reaches into is capped | Move what both use to `src/components/<area>/` as a pure move, and import it from there. |
| `hygiene.auditNamedTests` | Tests are named after behaviour, with no round prefix or suffix (`r19-…`, `…-r20.test.ts`) | Rename the file, or merge it into the behaviour's test (§3). |
| `hygiene.undatedReexportShims` | Single-module forwarding shims need a dated removal comment | Remove the shim or document the removal date (§3). |
| `hygiene.auditComments` | Keep audit IDs and review history out of source and test comments under `src/`, `scripts/` and `deploy/` (its templates too), root shell scripts, configuration, Compose and workflow files and `prisma/schema.prisma` | Keep the reason in the comment and put the ID in the commit trailer. |
| `hygiene.expiredCompat` | A dated compatibility marker expires the day after its removal date in UTC | Retire the fallback or shim by its deadline (§3). |
| `hygiene.crossDomainReexports` | A non-index `src/lib` file does not forward names from another domain; each forward is a second import path | Import from the owning domain's public module and delete the forward, or date it with `compat(remove by …)` (§3). |
| `size.oversizedFiles` | Existing files over 500 lines may only shrink | Split by responsibility, as a pure move first (§4). |
| `size.oversizedFunctions` | The number of production functions over 200 lines may only decrease | Extract a cohesive operation or child component. Use `--verbose` to find the longest functions. |
| `legacy.useEffectApiGetFiles` | UI effects must avoid `api.get` calls, including through local helpers | Load data through the shared hooks in §2. |

An improvement also fails `arch:check` until it is recorded: `npm run gen` does it. `npm run arch:check -- --verbose` lists the files behind every number.

## CI & Local Verification (Mandatory for All Agents)

- **`main` takes only commits that have passed, from everybody.** Run `npm run gen`, commit, then `npm run ship`: it checks types, lint, the static rules and the tests beside what changed on this machine, pushes the commit to `gate/<commit>`, waits for CI on it (about ten minutes, five for documents) and moves `main` to exactly that commit. GitHub refuses any other push to `main`. Never work around it, and never push unfinished work to see what CI says: `npm run ship -- --here` tells most of it in a few minutes.
- **What CI checks depends on what changed** (`scripts/ci-scope.mjs`). Firefox, WebKit and Windows run every night and for a version that is not released yet; coverage, every page in every size and theme, and the search for known vulnerabilities run every night at 02:23 UTC.
- **A test must not depend on luck.** Wait for a condition, never for a fixed time; give no wait a shorter limit than the default; write below `os.tmpdir()`; expect nothing from the order of files or of the tests in one: they are shuffled, every night anew, and what a test told a stand-in to answer ends with it, so a default belongs in the stand-in's implementation (`vi.fn(async () => [])`) or a `beforeEach`. Each PostgreSQL test file has a database of its own, which is dropped after it: write no clean-up at the end. A test that `ship` lists as passed only on the second try is a race to find, not noise.
- **By hand:**
  - Static rules, generated files and indentation (two spaces, tabs in Go): `npm run check:static`. Every metric in `scripts/arch-check-baseline.json` may only go down; `npm run gen` records what has improved and refuses to record what has become worse. Never raise the baseline to get a change through (`--allow-regression` needs owner sign-off).
  - Everything but the browser: `npm run ci:local` (`ci:local:full` adds coverage and the production build). The whole unit suite takes several minutes; `npx vitest run --changed origin/main` runs what a change touches.
  - PostgreSQL integration tests, against a dedicated disposable `*_test` database: `RUN_DATABASE_INTEGRATION_TESTS=1 DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/vcontrolhub_test npx vitest run integration`.
  - Browser specs on Chromium: `npm run ci:local:e2e -- workflows` after `ci:local:full`, or `npx playwright test <spec> --project=chromium`.
- On Windows dev machines where `node`, `bash`, or `pg_ctl` are not on the default `PATH`, prepend the local toolchain paths (e.g. `E:\platform\node-v22.23.2-win-x64;C:\Program Files\Git\bin;E:\platform\pgsql\bin`) before running commands.

See [docs/ci-gates.md](docs/ci-gates.md) for local gates, branch protection, and CI footguns.
