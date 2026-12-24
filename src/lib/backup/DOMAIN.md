# Backup domain (`src/lib/backup`)

Read this before changing backup creation, scheduling, delivery, restore or retention. When you change an invariant, update this file in the same commit.

## What it owns

Platform database, files and full backups (`BackupRecord`), per-server archives (`VpsBackupRecord`), their schedules and the tools for verifying and recovering artifacts. A record describes an artifact. A `Job` owns one attempt to produce or consume it. The two lifecycles can diverge after a crash.

| File | Owns |
|---|---|
| `service.ts`, `service-types.ts`, `service-crud.ts` | Platform API, portable paths, record visibility, status transitions, void and retry |
| `schedule-policy.ts` | Shared name and cron validation, and the revision and due-time fields of both occurrence claims |
| `schedule-service.ts`, `schedule-worker.ts`, `job-worker.ts` | Platform occurrence claim, tick admission and queue execution through `defineJob` |
| `artifact.ts` | Portable path segments, minimum archive size and platform artifact names |
| `service-runtime.ts`, `service-policy.ts`, `artifact-reader-claim.ts` | Local creation, restore plans, drills, retention planning and exclusive pruning |
| `migration-package.ts`, `migration-archive.ts` | Migration authorization and record registration, versioned manifest, path checks and private tarball staging |
| `offsite-uploader.ts`, `offsite-catch-up.ts`, `offsite-retention.ts`, `recovery-offsite.ts` | Remote delivery, shared keyset pagination for pending uploads, cleanup and recovery |
| `vps-backup-service.ts`, `vps-backup-job-worker.ts`, `vps-backup-schedule-*.ts`, `vps-backup-retention.ts` | Server-scoped archives, their queue, schedules, offsite retry and resumable local removal |
| `stale-records.ts` | Set-based recovery of orphaned running records and pending VPS records |
| `headline.ts` | The page's one line: newest successful backup and its offsite copy, a failure since, a schedule whose occurrence passed without a success of its type (due time read from the schedule, one scheduler tick of slack), and the newest drill |
| `host-archives.ts` | The full archives the host's own timer leaves in the backup directory, which have no record: the newest one for the headline of a platform administrator, and whether it is overdue by its own rhythm |

## Lifecycle

`PENDING → RUNNING → COMPLETED | FAILED`. Platform records can also move from `PENDING` or `FAILED` to `VOIDED`. A platform retry moves only `FAILED → PENDING`, with a new path and a compare-and-swap on `updatedAt`. A VPS retry creates another record. Both record types commit `PRUNING` before local removal so cleanup can resume after a crash.

The platform worker claims create, restore, retention, drill and offsite sync in one ordered queue. Its first claim waits one poll interval. Record-only orphan recovery runs independently at startup and every 15 minutes. The platform scheduler starts immediately and admits a retryable tick under `backup-schedule-enqueue`. VPS creation uses `defineJob` and VPS scheduling uses a locked `defineSweep`. Both VPS workers wait a full interval before the first tick.

The enqueue transaction saves the creating job's `jobId` on each platform (`backup.create`) or VPS (`vps-backup.create`) record. Platform retries replace the link. VPS retries link the new record. Synchronous and imported records start unlinked. A manual create repeated by the same creator with the same type and note, while the earlier record is `PENDING` and its job has not been claimed, returns that record instead of queueing another (serialised by `backup-create-request`); a repeated retention run with the same limits returns the waiting job (`backup-retention-request`). A void that wins the status check cancels the active platform create in the same transaction. Platform writers store the portable string type and its recognized `BackupKind` together. Internal job links and kind fields stay out of record responses.

## Invariants

1. **Authorize against the live owner.** A platform archive can contain every customer. A queued create checks its submitting user, including a retry by another administrator: active, no forced password change, no customer membership, `admin`. A deleted submitter must not turn into a system run. For VPS work re-read the record and server under `withServerInUse`, check the expected customer, the creator's `server:write`, a live customer and `manage` access to an enabled server.
2. **Queue an occurrence exactly once.** `dispatchDueSchedule` advances the due occurrence, creates its pending record and enqueues `backup.create` in one transaction. A lost compare-and-swap creates nothing. The worker claims the record separately: only `PENDING`, with matching path and revision for platform backups. A second worker may not fail another worker's running row.
3. **Fence final writes.** Pass the lease abort signal through the worker and command runner. A platform result with a job claim checks job id, worker, attempt, `RUNNING` and an unexpired lease `FOR SHARE` in the same transaction as the record update. Match the running record and its attempt's path. A lost lease cannot write failure over a newer result.
4. **Verify the local artifact first.** Resolve platform paths beneath `backups/` with `resolveBackupPath`; reject traversal, leading slashes, backslashes, empty segments and NUL. VPS paths have their own validator. Platform creation requires at least 32 bytes and stores the size and SHA-256 before offsite delivery. Full creation requires coverage. An upload failure does not undo local completion. A replay of a completed create may retry a missing offsite copy without recreating the archive. Offsite retention expires an object's references and records an `OffsiteBackupPendingDeletion` intent in one transaction, then deletes from S3 only after the commit; a later run finishes or retires the intent, and an unversioned one only while the object still matches its recorded size, ETag and modification time.
   A shared prefix alone never authorizes removal. Match destination-bound receipts or a verified pending deletion, with exceptions for generated probe and recovery bundle names. Only recognized bundles participate in newest-recovery protection.
   A receipt records a version id only when the store names a real version: the `null` a bucket reports for a copy written while versioning was off or suspended is recorded as none (`receiptVersionId`, applied where an id comes from the store). Readers take a stored id as it is.
   An unversioned receipt names its object by what the store reported right after the upload (`readUploadedObject`): the ETag and modification time, kept in `offsiteEtag` / `offsiteModifiedAt` for VPS records and in the receipt for platform backups. Download, deletion and retention accept only that object (`isUploadedObject`) with the stored size. A receipt written before the report was kept can only require an object that is not newer than the upload, which holds while this host's clock is not behind the store's; never widen that comparison with a tolerance.
   The platform panel counts a copy as verified only after a matching HEAD for the current endpoint, bucket and prefix. A probe result is separate evidence, scoped to the tested destination. Its audit entry stores the outcome without credentials or raw provider responses.
   VPS downloads use the recorded destination and version. For an unversioned receipt, the GET must still be unversioned, have an ETag, match the recorded size and predate or match upload completion. Compare the recorded SHA-256 with the returned checksum when available.
5. **Restore offline.** `prepareOfflineRestore` checks visibility, completion, type, local file and a matching recorded checksum before preparing commands. Nothing queues a restore job and the durable worker takes none (the release that retired the type failed the `backup.restore` jobs earlier installations had queued); a verification drill must not overwrite the live installation.
   The import reads the dump with one grammar (`createPsqlMetaCommandFilter` with the target schema). Its only stored code is the trigger functions the installation's migrations define, with any body they have had (`triggerFunctions`); the reset before the import drops those functions by name, so a migration newer than the backup creates its function again.
   FULL archives include a scrypt check with a fresh random salt for the configured encryption key even when environment files are excluded. Verify it before importing into an environment that retains its own key. Compose requires a matching check or matching archived key material.
   Native database-only restores from FULL archives retain the target environment. Before importing, verify the target ENCRYPTION_KEY and any override in RUNTIME_ENV_FILE (default .env.runtime) against the archived key or salted check. The same rule applies to native FULL imports carrying only the salted check.
6. **Scope retention and serialize file removal.** No unscoped platform prune: require a customer, one schedule or explicit platform scope. Both platform and VPS schedules reload the active policy and prune only records bearing that schedule's ID. Manual backups require explicit cleanup or deletion. Only the daily offsite tick applies the separate object retention policy. Before unlink, exclude readers under `platform-backup-artifact` and check pending/running reader jobs. Commit `PRUNING` first. Under `backup-retention-path` delete the claimed row and unlink only the last reference to the normalized artifact key. An already missing file permits cleanup.
   VPS retention records `localDeleteRequestedAt` with `PRUNING` under `vps-backup-artifact`. Resume that intent even after a schedule changes or disappears. After unlink, delete the row if no offsite copy remains. Otherwise clear the local path and intent and return the record to `COMPLETED` with its offsite receipt.
7. **Recover records independently of jobs.** Exclude live work before `LIMIT` and lock candidates with `SKIP LOCKED`. A stale platform pending record without a pending/running create becomes `VOIDED`; an orphaned pending VPS record becomes `FAILED`. A stale running record without a live job lease becomes `FAILED`, preserving the retry path.

## Tests

- `__tests__/schedule-crash-recovery.integration.test.ts`, `owner-revocation.integration.test.ts`, `backup-stale-running.integration.test.ts` and `vps-backup-stale-running.integration.test.ts` cover ownership and recovery.
- `__tests__/offline-tools.test.ts`, `offsite-catch-up.integration.test.ts`, `platform-retention-scope.integration.test.ts`, `artifact-reader-claim.integration.test.ts` and `retention-claim.integration.test.ts` cover integrity, delivery and deletion. `unversioned-offsite-copy-identity.test.ts` covers which object an unversioned receipt names.

## Known debt (do not copy)

Platform and VPS backups have different retry semantics, payload keys (`backupId` versus `recordId`) and artifact locks. Do not infer one from the other. A database rollback cannot restore an unlinked file; retain the committed pruning claim and restartable cleanup.
