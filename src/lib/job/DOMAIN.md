# Durable job domain (`src/lib/job`)

Read this before changing the queue, lease handling, recovery or a worker that claims a `Job`. When you change an invariant, update this file in the same commit.

## What it owns

The durable PostgreSQL work queue (`Job`) and its event history (`JobEvent`). A job type identifies persisted work. A worker id identifies the process claiming an attempt. They are different namespaces.

| File | Owns |
|---|---|
| `service.ts`, `service-queue.ts` | Public queue API; enqueue, concurrency budgets, ordering and claim |
| `claim-context.ts`, `service-lifecycle.ts` | Attempt binding, renewal, completion, retry, terminal failure and cancellation |
| `lease.ts`, `heartbeat-runner.ts` | A worker's lease, from its description in `src/lib/workers/definitions.ts`, and aborting work on lease loss |
| `active-job.ts` | Pending and running job checks, advisory-locked admission of retryable ticks |
| `detail-query.ts` | Current executor identity, runnable attempts and transactional cancellation with the owning detail |
| `runner.ts`, `poll.ts`, `drain.ts` | Queue consumers, locked sweeps, ownership checks and in-flight work during shutdown |
| `service-maintenance.ts`, `orphan-pending.ts` | Stale running jobs, terminal history and orphan cancellation |
| `events.ts`, `service-internals.ts`, `metrics.ts` | Journal, transaction-aware event writes and queue metrics |

## Lifecycle

`PENDING → RUNNING → COMPLETED | FAILED`. A retryable failure can return to `PENDING` with a new `availableAt`. A scoped cancellation can move either active state to `CANCELLED`. An expired running attempt with budget left can be claimed directly.

## Invariants

1. **Publish work with its owner.** Pass the transaction client to `enqueueJob` when creating a domain record and its job together. Enqueue, claim and cancellation events written on a transaction client must succeed before commit. Propagate insert failures so PostgreSQL can roll back the transition and its detail together. Outside a transaction event writes are best effort. Consult the job row for current state.
2. **Claim once per attempt.** `claimNextJob` checks eligibility after waiting for a connection and the capacity lock. It considers due pending or lease-expired running rows with `attempts < maxAttempts`, ordered by aged priority, running work for the customer (creator for unassigned work), availability, creation and id. `FOR NO KEY UPDATE … SKIP LOCKED` excludes competing claimers without blocking the event foreign key. The conditional update increments `attempts` and starts the lease and heartbeat at claim time.
3. **Apply capacity before selecting the winner.** Enabled caps serialize count-and-claim with a transaction advisory lock. Per-customer, per-creator and per-storage-node limits apply before `LIMIT`. `JOB_MAX_CONCURRENT_PER_TEAM` (default 0, unlimited) covers all creators and job types of each customer. Unassigned jobs use the other budgets only. Work in flight is a `RUNNING` job whose lease has not expired; a sweep's single attempt waits only for such a row too. A waiting playbook and an archive extraction intent do not consume execution capacity: the playbook needs its child commands to run.
4. **Fence every callback.** The claim is `(id, RUNNING, workerId, attempts)`. Pass the claimed attempt explicitly across async contexts; a callback that neither passes it nor runs under its claim's binding is refused with an error. A heartbeat and a settlement both need a live lease. A zero update count means the worker lost the right to write, even if the same worker id reclaimed the job.
5. **Stop on lease loss.** `runWithLeaseHeartbeat` aborts its signal on a failed or zero-count renewal and has an independent deadline for hung renewals. The deadline advances from the start of a successful renewal. Propagate the signal to long operations; a `LeaseLostError` does not authorize another failure or completion write.
6. **Retry only when allowed.** `failJob` checks the remaining attempts; `failJobTerminal` ends the job immediately. Stale recovery uses the lease cutoff alone: every claim stamps a lease. Put private inputs under `payload.secrets`. `enqueueJob` seals that whole JSON value, and only the worker opens it. The PostgreSQL trigger `forget_job_secrets` removes it in the statement that ends any job, including bulk writes. A retry keeps it. Quick Service installs put their whole template and notice there. Never copy these inputs into the result, journal or error. A person's cancellation uses `activeCustomerTeamWhere(session)`, matching the journal and backlog.
7. **Keep stored identifiers readable.** `Job.type` is a string. Composition supplies the known types and those the worker descriptions name to `cancelOrphanPendingJobs`. Both `updatedAt` and `availableAt` must be old. The default soft cutoff is one day for unknown types; the seven-day cutoff applies to never-started, zero-attempt jobs except the ITSM outbox. Recheck eligibility, timestamp and attempts when cancelling. Pruning completed rows by type leaves out those queued with a retained payload `reason` until they are older than the terminal job retention: the alert worker keeps the evaluations AI Ops queued, which their action receipts link.
8. **Store the message, render it for the reader.** Write progress, failures and event messages with `encodeStructuredMessage`. Use `limitStoredMessage` for bounded fields so a long reason cannot break an envelope. Resolve these fields before clipping an excerpt, sending a notification or returning an API response. Arbitrary result payloads and command output stay opaque.

## Backlog metrics

`GET /api/jobs/backlog` requires `audit:read` and counts rows in the selected live customer scope. The worker view covers all live customers and unassigned jobs. One PostgreSQL snapshot supplies totals and up to twenty job types ordered by pending, running and failed work combined. `pending` splits into `ready` (due now) and `scheduled` (future availability, including retries). `oldestReadyMs` is null if none are due. `expiredLease` is part of `running`. Last-hour counts use retained completed and failed rows whose `completedAt` falls in the preceding 60 minutes, including both endpoints.

## Download admission

`DOWNLOAD_MAX_KIB_PER_SECOND_PER_TEAM` (default 0, unlimited) budgets source downloads in KiB/s per customer. A start takes the smaller of the requested speed and the free budget, persisted as `DownloadTask.maxSpeedKb` in the same transaction as its running state. Without a free share the worker defers the job for 30 seconds. The reservation follows the task, including detached curl processes and paused aria2 transfers, until it settles. Running tasks launched before the limit was enabled keep their current rate. An unlimited one occupies the whole budget. Speed changes reserve increases before contacting aria2 and release decreases after acknowledgement.

## Runner contract

Enqueue single-server work with `targetServerId`. Event access, task pages, totals and Quick Services check the current server grants in the query that reads the jobs. A requester can lose access after enqueue. A job without a target is hub work only when neither its payload (`serverId`) nor its type (downloads, VPS backups, Quick Service work on a remote instance) names a server: deleting a server clears its jobs' target, and they stay hidden from customer users. Only an explicit hub instance identifies local Quick Service work. A retried download retains its original attempt's server binding. Job status shared with service peers excludes private failure details.

An optional detail link identifies the current executor. Writers set it in the transaction that enqueues the job, so an unlinked detail has no executor, and a worker settles a detail only through its own link. Retrying with a new job replaces the link and leaves prior events on their original jobs. Pruning a job clears the link. A cancellation checks the linked job's type, customer and payload id. For a coordinated cancellation lock the job before changing the detail, then publish the invalidation after commit.

- Use `defineJob` for a queue consumer. By default it claims `type`. Supply a nonempty `types` list to have one ordered claim cover related job types, sharing capacity and priority across them. History pruning follows the completed row's type. The work callback receives the row, a captured `{ id, workerId, attempts }` claim, the poll reason, a lease abort signal and `reportProgress`. Pass the signal to long-running operations and the claim to fenced domain writes.
- A poll can prepare work once in `beforePoll`. If the first claim finds nothing, `retryOnIdle` can use that poll's preparation result to request one more claim. Intake and the deadline are checked again after the wait. `onIdle` receives the reason and preparation result only when the poll claimed nothing.
- For retryable scheduled ticks, `enqueueTickIfIdle` holds the enqueue lock through insertion and releases it before claiming. Both pending retries and running attempts block duplicate admission. Use `hasActiveJob(type, tx)` inside transaction-scoped locks.
- Return `{ result, afterComplete? }` for success, `{ terminalError }` for a permanent business failure or `{ retryError, afterFailure? }` for a retryable failure. Thrown work errors also use `failJob` with the original attempt budget. Only confirmed transitions permit cleanup. An ambiguous settlement error propagates without a second write. A `deferUntil` outcome returns a prematurely queued job to pending with a fresh attempt budget under its live claim.
- `withLock` holds a domain lock through dispatch and successful settlement. For an existing claim handed to a caller that owns recovery, `executeClaimedJob` renews and completes it, propagating interruptions to that caller.
- Use `defineSweep` for a scheduled operation with no queue consumer. The runner holds the session advisory lock across the live-row check, expired-row cleanup, transient single-attempt claim, dispatch, settlement and history prune. The callback returns its JSON result. A thrown error ends that tick.
- Both runners expose `start`, `stop` and `runOnce`. Startup polls immediately unless `delayFirstTick` is set. Both VPS workers wait one interval. `intervalMs` may be a resolver that reads a runtime setting at start (health sampling). Only a confirmed completion returns a result. Queue consumers can use `runNext` to report whether they claimed anything, including an attempt that later lost its lease.
- Domain leases outside the `Job` table (command requests, sync runs, upload finalization) renew through `runWithLeaseHeartbeat` too, with their own renewal SQL as `heartbeat`, their recovery threshold as `leaseMs` and, where the domain fixes a cadence, `intervalMs`.
- Use `checkpoint` for a short domain transaction. It locks the live job attempt before the write. AI scans commit the report and reserve an acknowledgement attempt together. Their `recoverCompletion` callback can return a still-owned job to pending after a lost acknowledgement. The next claim checks the saved report before delivering actions.
- Command dispatch passes the execution epoch to the executor. Playbook runs hold a per-playbook advisory lock and use a custom `settle` transaction on contention to return the attempt and queue the run together. A custom settlement must return the affected job count. Only a confirmed write allows `afterCommit`.
- Polls are serial by default. With `concurrency`, claims stay serial while admitted jobs may overlap up to the configured limit. With `fillSlots`, a poll claims up to the available slots and waits for its batch, allowing later ticks to refill freed slots. With `drainOnTick`, a timer poll prepares once and processes due jobs sequentially until the queue is empty or intake closes.
- Automatic poll errors retry after 1, 2, 4, … timer intervals, capped at one minute or the original interval when longer. A successful claim or idle poll restores the usual cadence. Manual polls, business retries, lease renewals and independent `onTick` work keep their own schedules. Busy ticks and older overlapping polls cannot clear a newer failure.
- Each runtime registration has its own `hostname:pid:uuid` identity. One heartbeat at a time reports the fleet every 15 seconds and repairs missing rows. Three consecutive automatic poll errors mark the affected worker `FAILED` until its poll recovers. The health check prefers a running replica with a heartbeat within 60 seconds of the reader's clock in either direction. Startup prunes records older than seven days.
- The first renewal must succeed within the original lease. Wait for any outstanding renewal before settling. A zero-row renewal or settlement, a renewal error, lease expiry or an expired shutdown deadline ends ownership. Report the lost attempt and skip further transitions and cleanup.
- Composition closes intake before stopping timers. A stopped poll cannot reopen intake or release the scan guard of a restarted worker. Command handoff, heartbeat-managed work and whole runner polls drain together for up to eight seconds, including claims in progress and confirmed cleanup. Lease renewals continue during that window. At the deadline abort outstanding work, release its execution slots and leave unsettled rows to lease recovery. Stop runtime heartbeats before the standalone process closes SSH and Prisma.
- The maintenance worker supplies `staleJobHandlers` from composition. Playbook reconciliation and terminal credential scrubbing share the exhausted-job transaction. Relay reconciliation runs after commit and isolates each failure for the later terminal sweep.

## Tests

- `__tests__/service.test.ts`, `runner.test.ts`, `runner-lifecycle.test.ts`, `terminal-result-and-lease-fencing.test.ts`, `heartbeat-runner.test.ts`, `lease.test.ts` and `events.test.ts` cover state, claim identity, renewal, shutdown and history.
- `__tests__/poll-backoff.test.ts` and `../workers/__tests__/runtime-*.test.ts` cover retry timing, overlapping runtimes, replica selection and recovery in PostgreSQL.
- `__tests__/job-secrets.integration.test.ts` covers sealing, retries, terminal transitions and older installs.
- `__tests__/service-concurrency.integration.test.ts`, `claim-event-lock.integration.test.ts` and `maintenance-eligibility.integration.test.ts` exercise PostgreSQL races. `../composition/__tests__/maintenance-worker.test.ts` covers orphan policy; `../__tests__/external-persisted-contracts.test.ts` freezes its type names.
- `../composition/__tests__/job-recovery.integration.test.ts` verifies rollback and post-commit effects. The VPS worker tests cover dispatch, fencing and retention. `../composition/__tests__/worker-startup.test.ts` exercises shutdown during startup and active work.

## Known debt (do not copy)

The implicit async claim binding does not travel through an arbitrary work handoff.
