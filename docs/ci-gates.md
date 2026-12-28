# CI gates & branch protection

`main` holds only commits that have passed. Nobody pushes to it directly, administrators
included: GitHub refuses a commit whose `CI` check is not green.

```bash
npm run gen              # write every generated file anew; they belong to your commit
npm run ship             # check here, then on GitHub, then move main
npm run ship -- --here   # only what is checked here
```

`scripts/ship.mjs` checks types, lint, the static rules and the tests beside what changed on this
machine for at most a minute and a half, pushes the commit to `gate/<commit>`, follows its CI run,
prints why a job failed as soon as that job ends, and moves `main` to that very commit once all
are green. A commit that fails leaves `main` as it was. The run the move starts finds the commit
checked and ends after a few seconds.

`scripts/ci-scope.mjs` decides from what changed what a run checks:

| Jobs | Run for |
|---|---|
| `checks` (`npm run check:static`: layers, permissions, texts, documents, generated files; then types and lint), `unit-tests` (four runners) | every change: some tests read documents, others the Agent's sources |
| `build`, `pg-integration`, `browser` on Chromium (pages, site, layout, journeys) | a change to anything but documents and the Agent |
| `go-agent`, `pg-integration` | `agent-files/` |
| PostgreSQL 14 and 18 migration, recovery and connection budgets, alongside the PostgreSQL 16 integration suite | full CI, including unreleased versions and scheduled runs |
| WebDAV provider interoperability (WsgiDAV and Nextcloud on private loopback ports) | PostgreSQL 16 integration job in full CI |
| Linux root-only restore and installer permissions | PostgreSQL 16 integration job, in a separate step |
| `docker` | the image, its install and runtime scripts, the packages, the migrations |
| `browser` on Firefox and WebKit, `windows`, `unit-tests-windows`, `dast-baseline` | full CI |
| `coverage`, every page in every size and theme, `turbopack-smoke`, `known-vulnerabilities` | every night (02:23 UTC), and by hand: `gh workflow run ci.yml -f nightly=true` |

Full CI runs nightly, on manual dispatch, for unreleased versions and when the change list is incomplete.
Changes to the CI pipeline, browser groups, Windows installation scripts, external WebDAV client,
driver, credentials, configuration or live provider test also trigger full CI.

The `windows` job runs `node scripts/windows-smoke.mjs` with the runner's PostgreSQL binaries (`PGBIN`).
It installs a Git archive of HEAD into a temporary directory with `install.ps1 -SkipTasks`, runs the
three PowerShell launchers and checks the build identity, login, authenticated OpenAPI, SSH gateway
and renewed worker heartbeats. The installer builds the application once. The database and all
three listeners use loopback ports. The Docker job shares the HTTP checks.

Both `pg-integration` and `coverage` start Redis alongside PostgreSQL. To run the login lockout and
security challenge tests locally, set `TEST_REDIS_URL` to a disposable loopback Redis instance
and run `npx vitest run redis.integration`.

All jobs of a run start together, so one run tells everything that is wrong. The job `CI` waits
for all of them and is the one check `main` asks for. Keep a suite that takes more than a few
minutes in a job of its own. Add every new job to both the `needs` of `CI` and the required jobs
in `scripts/ci-gate.mjs`. The gate rejects a missing or skipped required job and incomplete scope outputs.

`known-vulnerabilities` looks through the production packages (`npm audit`) and the native Agent,
standard library included (`govulncheck`), and keeps one GitHub issue about what it finds: a
problem published today is no fault of the commit it is found on. The Agent is built with the Go
release its `go.mod` names under `toolchain`, in CI and for a release: raise that line when the
issue names the standard library, publish a release and pin it
(`scripts/pin-native-agent-release.mjs`), or installed Agents keep the old one.

A `v*` tag starts `.github/workflows/release.yml`, which builds and publishes the release. It runs
`npm run verify` only for a commit without a green CI run: tag a commit after its run has passed
and the release is there within ten minutes.

## What keeps a run from failing for no reason

Of sixteen red runs in four days in December 2026, ten said nothing about the change they ran
for. What was behind them, and what keeps it away:

- **The machine was slow.** A test limit ends what is stuck and measures nothing: 60 seconds in
  Vitest, 90 in Playwright. `vi.waitFor`, `expect.poll` and Testing Library wait up to
  15 seconds for a condition (`src/test/setup.ts`, `vitest.config.mts`). Do not give a wait a
  shorter limit, and never pause for a fixed time and then expect a result.
- **Two suites met in one database.** With `RUN_DATABASE_INTEGRATION_TESTS=1` each test file works
  in its own copy of the migrated database (`src/test/own-database.ts`). It may count whole tables,
  and as many files run at once as there are cores.
- **A test passed on its second try.** It is tried once more, the run goes on, and it is named
  (`Passed only on the second try`): `npm run ship` lists such tests at the end. Look at the first
  try's trace before calling one flaky: a list that keeps its old rows, or a page that loads again
  after a save, only shows up in some orders of events.
- **One client, one allowance.** The server counts requests and sign-ins per client address. Each try of each
  browser test has an address of its own (`e2e/helpers/test.ts`); import `test` from there.
- **The registry or a mirror did not answer.** Installing packages, browsers and the PostgreSQL
  client is tried again.
- **Linux and Windows differ.** Tests write below `os.tmpdir()`, never to `/tmp`.

To find a test that passes by luck, run it often, crowded and without a second try:

```bash
npx vitest run <files> --retry=0 --maxWorkers=200% --sequence.shuffle.files --sequence.seed=1
npx playwright test <spec> --project=chromium --retries=0 --repeat-each=5
```

The order of files makes no difference, and the unit tests inside a file are shuffled by `vitest.config.mts`: in one
order for every change, here and in CI, and in a new one each night (`--sequence.seed=20261224` repeats that
night's). `mockReset` ends with each test what it told a stand-in to answer. A file that uses PostgreSQL keeps
its order, because its tests tell one story.

## Checking by hand

```bash
# Everything static, types, lint and all unit tests
npm run ci:local

# With the PostgreSQL integration tests, against a dedicated disposable database
TEST_DATABASE_URL=postgresql://... npm run ci:local

# Full local gate adds coverage, Next.js and runtime builds
npm run ci:local:full
```

`npm run typecheck` checks everything, tests included, and takes about 6 GB of memory (its heap may grow to 8 GB;
`VCONTROLHUB_BUILD_HEAP_MB` sets another limit). `next build` checks the application alone (`tsconfig.build.json`), within
the build's 4 GB.

In `agent-files/`, build `.` and `./cmd/vch-agent` with `go build -trimpath`. Alongside `TEST_DATABASE_URL`,
set `VCH_TEST_FILE_AGENT` and `VCH_TEST_CONTROL_AGENT` to their respective absolute binary paths.
Both suites need OpenSSL. On Windows use Go 1.27+ for `SSL_CERT_FILE` trust. Linux also tests graceful SIGTERM.
The control suite checks replay after a lost reply and uses [shared v1 samples](../agent-files/internal/control/testdata/poll-v1.json) to verify renewal and cancellation on successive 20-second heartbeats.

Run the push browser checks against the full gate's production build. Use
a PostgreSQL database ending in `_test` at `127.0.0.1` or `localhost` with
a role that can create databases. On Windows put Git Bash on `PATH`.

```bash
npx playwright install chromium firefox webkit
TEST_DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5432/vcontrolhub_test npm run ci:local:e2e
```

The runner seeds a fresh database, starts the custom server on loopback and
cleans up the server, storage and database on success or test failure. It stops
at the first failing suite with retries disabled. Traces and logs are in `.playwright-output/local/`.
Run one group with `npm run ci:local:e2e -- workflows` or substitute `public`,
`authenticated` or `ui`. Set `UI_FULL_MATRIX=1` to include the nightly Chromium matrix.

Every gate starts with `npm run check:static` (`scripts/check-static.mjs`), which runs its checks side by
side. It compares the checked-in route catalog, browser catalogs and documents with
what they are made from, without rewriting them: regenerate and review the one it names.

It also names a source file that does not indent with two spaces (Go keeps the tabs of `gofmt`),
and `npm run gen` rewrites it, templates included: write a tab that is content as `\t`. After
`git config blame.ignoreRevsFile .git-blame-ignore-revs`, `git blame` skips the commit that gave
all files one indentation; GitHub does so by itself.

On Linux outside CI, `npm run build` first asks systemd about
`vcontrolhub-next.service` and refuses when it cannot tell that no live
installation is being overwritten — which includes a checkout on a machine
that has no such service. In a checkout that is not an installation, run the
full gate as `VCONTROLHUB_ALLOW_BUILD=1 npm run ci:local:full`. Never set it in
the directory an installation serves; use `deploy/upgrade.sh` there.

## Routes and permissions

`npm run route:verify` is part of `npm run check:static` and runs before every build. It refuses a
navigation entry without a page, a method that asks for no permission, and a
route that names a permission it does not ask for. TypeScript refuses a
permission that is not in `PERMISSIONS`.

Every exported HTTP method is looked at on its own. `scripts/lib/route-method-permissions.ts`
follows each exported `GET`/`POST`/`PUT`/`PATCH`/`DELETE`/`HEAD`/`OPTIONS`,
including methods re-exported from sibling modules and local or `@/app`
helpers a method delegates to, and collects the permissions passed to
`withApiRoute`/`enforceApiGuard` options, `requirePermission`,
`sessionHasPermission`, `verifyBearerToken` and other permission checks. A
route whose `GET` is guarded fails the gate while its `DELETE` enforces
nothing. `npm run route:catalog` records the result as `methodPermissions`
next to `declaredPermissions`. A permission check delegated to `@/lib` domain code is
not followed: name the permission in the route module.

Methods that are open on purpose stand in `OPEN_METHODS` in `scripts/verify-route-catalog.ts`,
each on its own. An entry whose method is gone or asks for a permission by now
has to be taken off.

## Architecture ratchet

`npm run arch:check` is part of `npm run check:static`. It measures
domain and runtime import cycles in `src/lib`, undated re-export shims,
names forwarded from another domain by non-index `src/lib` files,
foundation and platform back-edges, private domain imports, audit-named test files (including a trailing round such as
`-r20.test.ts`), audit IDs in source and test comments under `src/`, `scripts/`
and `deploy/` (also in root shell scripts and `prisma/schema.prisma`),
expired compatibility markers, production files over 500 lines and functions
over 200 lines, and UI effects that call `api.get` directly or through a local
helper. Shared resource and directory hooks are exempt. What a single file shows
by itself is a lint rule (`eslint.config.mjs`).

`layers.privateDomainImports` counts production imports from outside each
domain listed in `DOMAIN_PUBLIC_ENTRIES` in `scripts/arch/entries.ts`. It caps
each caller and private target pair, including relative paths, re-exports,
dynamic imports and type references. Storage exposes `@/lib/storage` for
server operations and `@/lib/storage/client` for browser-safe helpers and types.
The same scan reports each declared entry that is missing or has no production
caller outside its domain under `layers.unusedDomainEntries`.

`compat(remove by YYYY-MM-DD)` remains valid through the named day in UTC.
The expiry check includes deployment scripts and Go agent comments. Both size
checks exclude translation dictionaries. The function count includes methods,
arrows and React components, measured from the first token through the last
line of the body.

The gate compares each metric with `scripts/arch-check-baseline.json`.

- A regression fails the gate: a number above the baseline, a new item in a
  listed metric (a new mutual import, a new oversized file), or a listed item
  that grew. Fix the code, not the baseline. `--write-baseline` refuses while a
  regression exists; raising a number needs owner sign-off and
  `--allow-regression`.
- An improvement fails too until it is recorded: run
  `npm run arch:check:baseline` and commit the baseline with the change, so the
  next regression is caught at once.

`npm run arch:check -- --verbose` lists the items behind every metric and
`--json` prints the measurements. `AGENTS.md` states the rule behind each
metric; the patterns live in `scripts/arch/`.

## Dictionary and deployment-asset gates

The static gate runs `npm run i18n:key-check`. The unit suite also checks
dictionary completeness and runs `deploy/verify-assets.sh` where
`systemd-analyze` is available. It checks shell entrypoints, systemd units
and the Compose configuration.

## GitHub branch protection (one-time, repo admin)

`main` requires the check `CI` and lets nobody bypass it:

```bash
gh api -X PUT repos/OWNER/REPO/branches/main/protection --input - <<'JSON'
{
  "required_status_checks": { "strict": false, "checks": [{ "context": "CI", "app_id": 15368 }] },
  "enforce_admins": true, "required_pull_request_reviews": null, "restrictions": null
}
JSON
```

## Known CI footguns (do not reintroduce)

| Footgun | Why it reds CI |
|---|---|
| Job-level `NODE_ENV=production` before `npm ci` | Skips devDependencies → missing `@tailwindcss/postcss` |
| Prisma `mockImplementation(async () => …)` without cast | Fails `tsc` (PrismaPromise ≠ Promise) — use `@/test/prisma-mock` |
| Bare `npm run build` on the live host | Blocked by `guard-live-next-build.mjs`; use `deploy/upgrade.sh` |
| Dual health UIs | Deleted; use `/health` + `/vps-status` only |
| Loading the bcrypt addon only inside test worker threads | Once the last worker holding it has exited, every later worker fails with `Module did not self-register`, so which files fail depends on the order they run in (a warm Vitest cache reorders them). `src/test/global-setup.ts` holds the addon in the main process for the whole run — keep it |
| A route that reads a large body behind `src/proxy.ts` | Next passes the route only the first `proxyClientMaxBodySize` bytes (34 MiB, `next.config.ts`) and does not fail the request. Keep the route's limit under it (`src/__tests__/next-config.test.ts` compares them), or leave the route out of the proxy's matcher and have it make the CSRF check and add the response headers itself |
| A response header set in `src/proxy.ts` | Next keeps the proxy's value and drops the route's own for the same name, so a policy set there replaces what the route chose (this is how the `sandbox` policy on user files was lost) |

## E2E / DAST build strategy

The independent `build` job checks the production application including generated route types.
`checks` also type-checks the tests and scripts. Only the disposable browser and DAST build steps
on Actions omit the repeated Next type pass. The final gate requires both checks for these runs.
Layout tests share one build and database with two Playwright workers using separate browser contexts.
Journeys that write to the database keep their isolated jobs and one Playwright worker per job.

E2E and DAST jobs **build in their own runner** (not via cross-job `.next`
artifacts). Rationale, in order of importance:

1. **Root cause of the historical "connection refused" is fixed.** The custom
   server's `uncaughtException` handler used to `process.exit(1)` on any thrown
   error, including the benign `Error: aborted` that Next.js raises when a
   client (notably Playwright/WebKit) drops the connection after
   `domcontentloaded`. That killed the server mid-suite. `src/server.ts` now
   tolerates `aborted` / `ECONNRESET` / `ERR_STREAM_PREMATURE_CLOSE` / `EPIPE`
   and logs them at `warn` level instead of exiting.
2. **Local build is still cheaper than artifact transfer.** It takes about two
   minutes. Cross-job artifact upload + download of `.next/` (~200 MB, must
   include hidden files via `include-hidden-files: true`) plus
   `prisma db push` in the consumer job costs roughly the same wall-clock and
   adds a failure mode (stale `BUILD_ID`, partial upload).
3. **Every build starts afresh** (`next.config.ts` switches webpack's cache on
   disk off, and no job stores `.next/cache`). Restored from an earlier run it
   made the compiler of the server hold 4.2 GB instead of 1.9 GB, which is more
   than a build is given, and the build no faster (measured 2026-12-23: 210 s
   with it, 181 s without).

If you reintroduce cross-job `.next` artifact reuse later: set
`include-hidden-files: true`, verify `BUILD_ID` matches, migrate schema with
`prisma db push`, keep the server under `nohup` with a pid/log dump on failure,
and do **not** re-introduce a bare `process.exit(1)` on `uncaughtException`.

### Authenticated and product workflow gates

`e2e/groups.json` names the specs of each group and `scripts/run-browser-groups.mjs` runs them, in the
`browser` jobs and locally. A new spec that no group names fails `e2e-groups.test.ts`; add it to the shortest
of the journeys. Each job uploads
`.playwright-output/` with `include-hidden-files: true`: upload-artifact skips
hidden directories by default, which left the traces, screenshots and
page-error stacks out of the artifact. Every Playwright suite writes to its
own subdirectory, because Playwright empties its output directory when a run
starts, and the server log is copied next to them. The DAST job uploads
`.dast-output/` the same way.

The `site` group opens every page and the populated AI workspace; on Chromium its job also checks the
shared component reference (18 states). The regular route matrix uses English/light/320px and
Chinese/dark/1440px; the nightly job `every page and view` inspects all 540 combinations. The groups of
one job run one after the other because their global setup and teardown share an isolated account. Long
documents are captured in slices to respect Firefox/WebKit bitmap dimension limits.

The server-inventory workflow exercises 513 nodes, searching beyond the former
500-row limit, URL pagination/reload/back navigation and lazy batch targets.
It leaves the PWA service worker enabled. Visual fixtures that intercept
diagnostics block service workers, so worker activation does not compete with
Playwright request routing. Search assertions wait for the submitted URL before
checking the result count; equal page sizes alone do not prove a search ran.
Local rollback trees (`.next.*`, `node_modules.*`, `dist.*`) are excluded from
Git, TypeScript and ESLint inputs. Keep this exclusion when changing tooling.

The `pages` jobs run `e2e/authenticated-flow.spec.ts` after the public pages:

- `prisma/seed.ts` seeds roles/admin so the app can boot cleanly
- `E2E_ISOLATED_ACCOUNT=1` creates `vcontrolhub_e2e` (ACTIVE, no password reset).
  It is an administrator with a test password. Teardown checks ownership
  and restricts generated usernames and folders to this run's random marker.
  Setup requires a loopback database with a distinct `test`
  or `audit` marker in its name, or an `_ci` suffix while `CI=true`.
  To run a `test:e2e:*` script
  locally, point `DATABASE_URL` at such a database (for example
  `vcontrolhub_test`), never at the one an installation uses.
- `E2E_DIRECT_SESSION=1` mints a signed session cookie (avoids form-login +
  `mustChangePassword` redirects)
- Path covered: `/` → `/servers` → `/files` → `/settings` → dashboard chrome

The same group runs `e2e/public-status-board.spec.ts`: it
inserts public, hidden, maintenance, offline, never-sampled and 230 bulk status
board fixtures under a random prefix, restores the board's site row and deletes
the fixtures afterwards, and refuses any database that is not a loopback
audit/test/`_ci` database. The browser-test server runs with
`HEALTH_SAMPLE_INTERVAL_MINUTES=60` (CI and `ci:local:e2e` alike): at the
default five minutes the fleet sampler probed the fixture hosts during the run
and replaced the metric rows the spec asserts on.

The `layout` and `journeys` jobs run the complete non-destructive product workflow suite on Chromium,
cut into parts of about equal length. It renders every concrete authenticated page and exercises CRUD, files,
media/image-bed, settings, monitoring, downloads, server diagnostics, and team
workspaces against an isolated account and synthetic unreachable VPS. Missing
fixtures are assertions, not silent skips. Full multi-browser coverage for all
workflow specs remains available through `npm run test:e2e:cross-browser`.

The workflow suite also includes populated provider/search/job-event dialogs
at narrow widths and short heights, plus live tenant and role-revocation API
checks. Tenant fixtures require a loopback audit/test database.

Its cross-page journeys (`e2e/helpers/local-journey.ts`) follow one task from
start to end: AI execution modes, audit export, backup and restore drill, budget
drafts, customer switching, deployment rollback, incidents, media scan, live
notifications, quick-service review, two-factor recovery and shares. Each one
creates its own customers, accounts, servers and files and removes them again, and
all refuse a database whose name does not end in `_test`. The app and the tests
share `STORAGE_ROOT`, `IMAGE_UPLOAD_DIR`, `FILE_VERSION_DIR` and `BACKUP_DIR`, and
the server needs `AI_PROVIDER_PRIVATE_HOSTS=127.0.0.1` for the model provider the
AI journey plays. `E2E_VIEW=phone` runs them at phone size.
`storage-grant-boundaries` checks over HTTP, on the same terms, what a storage
grant and a change of customer allow.

Responsive route sweeps use a fresh browser context per route with the signed
test session restored. They wait until the page's requests have settled; a page
that polls (monitoring, traffic) asks again every few seconds, so avoid
unconditional `networkidle` there. Navigation and authentication workflows
retain their normal shared browser context. Do not reuse unresolved request
bookkeeping across hard navigations.

Hook tests must preserve stable context function identities and await observable
initial loading completion before testing actions. An empty `act` callback does
not guarantee a zero-delay mount timer has completed.

### Specs no workflow runs

`npm run test:e2e:nightly` runs every spec, but no workflow calls it: the
scheduled run only adds the full matrix of `ui-site`. Two specs that need
nothing beyond the isolated account had stopped matching the product while no
workflow ran them (fixed 2026-11-12: server fixtures without a customer were
invisible to the signed-in account, and the files spec drove the drive as it was
before its redesign): `ui-upgrade` (servers, files, settings, monitoring ×
language × theme × width, with axe) and `file-enhancements` (paused upload across
pages, favourites and tags, copy / move / delete jobs) are now part of
the journeys. The specs below still run only when someone starts them; run them after
changing the pages they cover:

| Spec | Needs |
| --- | --- |
| `windows-rdp` | `E2E_RDP_CANARY=1` for the fixture test; the ticket test sends `E2E_RDP_ORIGIN` (by default the base URL) as its origin, which must be in the server's `SSH_WS_ALLOWED_ORIGINS` |
| `ssh-terminal-layout`, `ssh-terminal-modes`, `ssh-terminal-resilience` | the app **and** `dist/ssh-ws-proxy.js` on a test database, `E2E_SSH_LAYOUT_LAB=1` / `E2E_SSH_LAB=1`, and `SSH_WS_ALLOWED_ORIGINS` listing the app origin and the relay origins `http://127.0.0.1:3495`–`3497` |
| `live-production-acceptance` | a real installation and an explicitly authorised VPS; see the header of the spec |



## Coverage

The nightly `coverage` job fails below the floors in `vitest.config.mts`, which stand a few points under what is measured.
Route shells (`page.tsx`, `layout.tsx`, …) and files that only pass names on are not counted. Raise the floors when the
measured value has risen; never lower them for a change.


## Public status overall=warning (not a CI failure)

`/api/status` unauthenticated returns only `{ summary: { overall } }`. The
authenticated payload separates these checks:

| check | status | meaning |
|---|---|---|
| database | healthy | DB reachable |
| servers | healthy | enabled VPS inventory present (no live SSH probe) |
| storage | healthy / warning | warning when active storage is `UNHEALTHY` (e.g. SFTP auth failed / remote path missing), or no node has been checked |

So `overall: warning` is **expected** while any active storage node stays unhealthy —
fix the node credentials/path, do not treat the public summary alone as "app down".

Storage belonging to deleted customers (`Team.deletedAt` set) is excluded from
both status summaries and lazy health probes (`liveCustomerRowsWhere()` in
`lib/auth/team-scope`). Those records are retained for ownership history, so
missing retired directories must not cause live-service warnings. Legacy storage
with a null `teamId` still participates in health checks.

## Agent management boundary

- The lightweight host Agent uses its own outbound HTTPS protocol for heartbeat,
  metrics, and approved command jobs. It is not implemented as an SSH sampling
  extension and does not require an inbound port on managed hosts.
- Agent mode retains SSH credentials for bootstrap and automatic fallback.
  Once an Agent has claimed a command, the executor must not replay that command
  over SSH because mutation commands may not be idempotent.

## Operational runbooks (upgrade and deployment gates)

These are the operator-facing contracts behind the automated gates. Each item
names the mechanism, what it protects against, and the runbook when it fires.

### Pending migrations: additive or reviewed

`deploy/check-upgrade-migrations.mjs` classifies every pending migration as
additive (auto-approved) or destructive (blocks the upgrade, unless somebody reviewed
it: `npm run prisma:approve -- <migration>` writes the digest of its SQL beside it, and
a later change of the SQL needs another review).

### `TRUSTED_PROXY_HOPS` and the `X-Forwarded-*` contract (A-07)

- `TRUSTED_PROXY_HOPS=0` (the Compose default: the app is published directly):
  the custom server stamps every request with its connection's own address
  and deletes any client-supplied copy of that header
  (`src/lib/http/peer-address.ts`). Rate-limit buckets and audit IPs key on
  the real peer, never on a spoofable header. Do not put a proxy in front
  without raising the hop count.
- `TRUSTED_PROXY_HOPS=N>0` (e.g. 1 for the shipped Caddy `reverse_proxy`):
  `getClientIp` walks `X-Forwarded-For` N entries **from the right** —
  the entry contributed by the nearest trusted proxy. A client cannot rotate
  buckets by sending extra leftmost entries.
- Put an explicit reverse proxy in front of the Compose `app` service → set
  `TRUSTED_PROXY_HOPS` to the proxy count, and make sure the proxy appends
  (never overwrites) `X-Forwarded-For`.

### Release migration and multi-replica starts

Docker and every native installer run the same release migration,
`scripts/release-migrate.mjs`, so containers and hosts reach the same data
state after an upgrade. `docker-entrypoint.sh`, `deploy/install.sh` and
`deploy/upgrade.sh` (through `apply_release_migrations` in `deploy/package.sh`)
call it. Under one PostgreSQL **session** advisory lock it
reruns the reviewed-migration preflight (`deploy/check-upgrade-migrations.mjs`),
optionally snapshots the database, applies `prisma migrate deploy` (data
migrations included), seals stored secrets that older releases left in plain
text or in the three-segment format (`scripts/seal-stored-secrets.ts`: it needs
`ENCRYPTION_KEY`, so it cannot be SQL) and optionally runs the seed. Key facts:

- The lock (`pg_try_advisory_lock(45056, 0)`) is bounded: a run that cannot
  take it within `VCH_MIGRATION_LOCK_TIMEOUT_MS` (default 30 seconds) fails
  instead of queueing behind a long migration. Older entrypoints used the same
  key, so replicas of two releases still serialize during a rolling start.
- The lock key is deliberately outside the platform's own namespaces
  (45057–45099, `src/lib/concurrency/advisory-lock.ts`), so release locks
  can never collide with in-app locks.
- A session lock dies with its connection: a crashing container releases it
  automatically; no stale-lock cleanup exists or is needed.
- Every step fails fast (non-zero exit) — a partially migrated replica must
  not serve traffic. Unreviewed pending SQL stops the run unless an operator
  who reviewed it runs `node scripts/release-migrate.mjs --allow-unreviewed`
  once (in Docker: `docker compose run --rm app node scripts/release-migrate.mjs --allow-unreviewed`).
- Multi-replica rollout: set `RUN_MIGRATIONS_ON_START=false` and
  `SEED_ON_START=false` on all but one replica (e.g. a one-shot `migrate` job
  or the first replica). With both false, the entrypoint skips the whole
  block — no lock, no migrate, no seed — and the remaining replicas leave
  start-time database work to the single owner (they still wait for the
  database healthcheck via `depends_on`, not for each other).
- Pre-migration snapshot: with `RUN_MIGRATIONS_ON_START=true`, pending
  migrations and a database that already holds data, the release migration
  (`--pre-migrate-backup`) first dumps the database under its lock to
  `BACKUP_DIR` (default `/app/backups`) as `pre-migrate-<UTC timestamp>.sql.gz`.
  A failed dump stops the start before any migration is applied. Two switches sit next to
  `RUN_MIGRATIONS_ON_START` in `docker-compose.yml` and are read from the
  host environment / `.env`:
  - `SKIP_PRE_MIGRATE_BACKUP` (default `false`): `true` migrates without the
    snapshot. For a start right after a volume snapshot, or when the server
    is newer than the bundled `pg_dump`; set it back afterwards.
  - `PRE_MIGRATE_BACKUP_KEEP` (default `5`, minimum `1`): how many of the
    newest `pre-migrate-*.sql.gz` files are kept once a new one is written.

  Footgun: a variable that the entrypoint reads but `docker-compose.yml`
  does not list under `environment` never reaches the container, whatever
  `.env` says. Both switches were in that state until they were added to the
  compose file; add `VCH_MIGRATION_LOCK_TIMEOUT_MS` there before relying on
  it. `deploy/install.sh`, `deploy/upgrade.sh` and the Windows
  `publish-release.ps1` run the same release migration with
  `--pre-migrate-backup`, so they honour the same two variables. The keep count
  covers `pre-migrate-*.sql.gz` and the `pre-upgrade-*.sql.gz` dumps earlier
  upgrades wrote, by the timestamp in their names; scheduled backups keep their
  own retention.

### Team soft-delete vs SetNull quarantine semantics (D-06)

Two distinct mechanisms protect tenant data — do not conflate them:

- **Soft delete (`Team.deletedAt`)**: a platform administrator "deletes a
  customer". Every row stays, scoped and unreachable; members lose access at
  the next session check; restoring clears the field and access returns.
  Operational surfaces (health probes, status summaries) exclude these rows
  via a `team: { deletedAt: null }` filter
  (`liveCustomerRowsWhere`, `activeCustomerTeamWhere` in
  `src/lib/auth/team-scope.ts`).
- **`onDelete: SetNull` (quarantine)**: when a physical `Team` row is hard
  deleted, its dependent rows keep their data but get `teamId = NULL`. Such
  rows are **quarantined, never shared**: a non-admin tenant selector treats
  `teamId: null` as an empty match (`strictCustomerScope`'s `id IN ()`, or the
  explicit null check in `serverTeamWhere`), so a member of another customer
  can never see them — only a platform admin's all-customers view still lists
  them, for audit. Operational liveness keeps probing them
  (`liveCustomerRowsWhere` also matches `teamId: null` — those rows still
  consume runtime resources), which is exactly why they must be quarantined
  rather than deleted.

Operator rule of thumb: prefer soft delete from the UI (reversible, audited);
hard-deleting a `Team` row is only for scratch/CI databases and leaves
quarantined rows only an admin can inspect.
