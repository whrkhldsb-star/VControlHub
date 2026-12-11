# Durable job domain (`src/lib/job`)

Read this before changing the queue, lease handling, recovery or a worker that claims a `Job`. When you change an invariant, update this file in the same commit.

## What it owns

The durable PostgreSQL work queue (`Job`) and its event history (`JobEvent`). A job type identifies persisted work. A worker id identifies the process claiming an attempt. They are different namespaces.

| File | Owns |
|---|---|
| `service.ts`, `service-queue.ts` | Public queue API; enqueue, concurrency budgets, ordering and claim |
| `claim-context.ts`, `service-lifecycle.ts` | Attempt binding, renewal, completion, retry, terminal failure and cancellation |
| `lease.ts`, `heartbeat-runner.ts` | Worker lease presets and aborting work on lease loss |
| `service-maintenance.ts`, `orphan-pending.ts` | Stale running jobs, terminal history and orphan cancellation |
| `events.ts`, `service-internals.ts`, `metrics.ts` | Journal, transaction-aware event writes and queue metrics |

## Lifecycle

`PENDING → RUNNING → COMPLETED | FAILED`. A retryable failure can return to `PENDING` with a new `availableAt`. A scoped cancellation can move either active state to `CANCELLED`. An expired running attempt with budget left can be claimed directly.

## Invariants

1. **Publish work with its owner.** Pass the transaction client to `enqueueJob` when creating a domain record and its job together. The enqueued/claimed event uses that client and is awaited before commit; a separate connection cannot see the new parent. Outside a transaction event writes are best effort. Consult the job row for current state.
2. **Claim once per attempt.** `claimNextJob` considers due pending or lease-expired running rows with `attempts < maxAttempts`. It orders by aged priority, running work for the customer (creator for unassigned work), availability, creation and id. `FOR NO KEY UPDATE … SKIP LOCKED` excludes competing claimers without blocking the event foreign key. The conditional update increments `attempts` and stamps the worker, heartbeat and lease together.
3. **Apply capacity before selecting the winner.** Enabled caps serialize count-and-claim with a transaction advisory lock. Per-creator and per-storage-node limits apply before `LIMIT`. A waiting playbook and an archive extraction intent do not consume execution capacity: the playbook needs its child commands to run.
4. **Fence every callback.** The claim is `(id, RUNNING, workerId, attempts)`. Pass the claimed attempt explicitly across async contexts. A heartbeat needs a live lease. Settlement also accepts never-claimed, attempt-zero ticks without a lease. A zero update count means the worker lost the right to write, even if the same worker id reclaimed the job.
5. **Stop on lease loss.** `runWithLeaseHeartbeat` aborts its signal on a failed or zero-count renewal and has an independent deadline for hung renewals. The deadline advances from the start of a successful renewal. Propagate the signal to long operations; a `LeaseLostError` does not authorize another failure or completion write.
6. **Retry only when allowed.** `failJob` checks the remaining attempts; `failJobTerminal` ends the job immediately. Stale recovery uses the lease cutoff, or the heartbeat cutoff only for rows without a lease. Terminal quick-service transitions scrub payload credentials in the transaction. Cancellation uses `teamWhere(session)`.
7. **Keep stored identifiers readable.** `Job.type` is a string. Composition supplies the known types and cleanup callbacks to `cancelOrphanPendingJobs`. Both `updatedAt` and `availableAt` must be old. The default soft cutoff is one day for unknown types; the seven-day cutoff applies to never-started, zero-attempt jobs except the ITSM outbox. Recheck eligibility, timestamp and attempts when cancelling. Preserve unresolved ITSM review receipts during pruning.

## Tests

- `__tests__/service.test.ts`, `terminal-result-and-lease-fencing.test.ts`, `heartbeat-runner.test.ts`, `lease.test.ts` and `events.test.ts` cover state, claim identity, renewal and history.
- `__tests__/service-concurrency.integration.test.ts`, `claim-event-lock.integration.test.ts` and `maintenance-eligibility.integration.test.ts` exercise PostgreSQL races. `../composition/__tests__/maintenance-worker.test.ts` covers orphan policy; `../__tests__/external-persisted-contracts.test.ts` freezes its type names.

## Known debt (do not copy)

Worker-specific playbook reconciliation and quick-service scrubbing still appear in platform lifecycle code. Keep new domain wiring in composition. The implicit async claim binding does not travel through an arbitrary work handoff.
