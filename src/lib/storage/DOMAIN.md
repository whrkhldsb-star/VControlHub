# Storage domain (`src/lib/storage`)

Read this before changing `src/lib/storage`, `src/lib/files`, `src/lib/webdav`, `src/app/api/storage` or `src/app/api/files`. When you change an invariant, update this file in the same commit.

## What it owns

Storage nodes (Prisma `StorageNode`, driver `LOCAL | SFTP | WEBDAV | AGENT`) and the file index over them (`FileEntry`): path safety, access and quota, locking, uploads, versions, the recycle bin and directory sync. `offsite/` is the S3 client used by backups. Nothing else in the domain imports it, and it imports nothing from the domain.

There is no single facade. `service.ts` is a small barrel over `service-nodes` and `service-entries` (plus overview, editable and direct-access helpers), and most callers import modules directly.

| File | Owns |
|---|---|
| `path-utils.ts`, `managed-path.ts`, `open-local-file.ts` | LOCAL path validation and containment; opening a file and checking what was opened |
| `remote-containment.ts`, `remote-path.ts`, `ssh-credentials.ts`, `sftp-node.ts` | SFTP containment, credentials and host-key pin, team-scoped node loading |
| `agent-file-client.ts`, `agent-file-queue.ts`, `webdav-client.ts` | AGENT and WebDAV clients (`createRemoteStorageClient`) |
| `fs-backend.ts`, `file-content.ts` | Two per-driver adapters (`*BackingObject`, `StorageFile*`): most driver branching lives here |
| `access-control.ts`, `quota-policy.ts`, `readable-scope.ts` | The authorization gate, path grants, quota, listing scope |
| `mutation-lock.ts`, `operation-lock.ts`, `file-overwrite-lock.ts` | Advisory-lock rules |
| `archive-access.ts`, `recycled-backing.ts`, `file-versions.ts` | Recycle bin and permanent purge; version snapshots, restore, retention |
| `resumable-upload.ts`, `upload-target.ts`, `file-write-index.ts`, `reconcile-buffer-write.ts` | Upload finalization; index-first writes with rollback |
| `sync-reconcile.ts`, `local-sync.ts`, `sftp-sync.ts`, `webdav-sync.ts` | Directory sync into the index |
| `service-nodes.ts`, `service-entries.ts` | Node CRUD, re-root and unmount; index entries |

## Invariants

1. **LOCAL paths stay inside the node.** Every LOCAL disk access resolves its path with `resolveStoragePathWithinBase` (directly or through `resolveManagedLocalPath` / `resolveManagedLocalEntryPath`). It refuses `.` and `..` segments and any symlink hop below the node root. Reads go through `openManagedLocalFile`: it opens with `O_NOFOLLOW`, then compares the opened handle's real path with the expected one.
2. **Remote paths stay inside the node.** SFTP calls use the path returned by `resolveStorageRemotePath`, which refuses a target whose real path leaves the node root. That check and the operation after it are separate SFTP requests; the race is documented in `remote-containment.ts`. WebDAV refuses `.` and `..` segments. AGENT refuses `.vch-*` names.
3. **One authorization gate.** Every read, write or delete goes through `assertStorageAccess`, or `lockStorageWriteAccess` for writes. It checks, in order: the role permission (`storage:read`, `storage:write` or `storage:delete`); that the session's active customer can see the node (`activeCustomerTeamWhere`); then path grants. Node loaders filter by customer only when given a session. That stops id guessing but is not authorization.
4. **Path grants narrow access; they never widen it.** Global managers and `storage:manage-node` skip grants. A user with no grant rows on a node gets their role's permissions on the whole node. Every listing query (page, count and facets) applies the readable scope from `readable-scope.ts`.
5. **Customer roots.** A LOCAL node created by anyone but a global manager must sit under `<storage root>/teams/<teamId>` (`service-nodes.ts`). An SFTP node must be bound to a server, and its credentials come from a server of the same customer.
6. **Locks.**
   - Path locks are advisory locks on the lower-cased `<nodeId>:<path>`, held exclusive, with every ancestor up to `<nodeId>:` held shared (`storagePathLockIds`).
   - `lockStorageMutation` takes them all in one transaction on a dedicated connection (namespaces `storage-file-operation`, `storage-quota`, `storage-editable`), in sorted order, and releases them by rollback.
   - Overwrites take the path lock. Delete, move, copy, new folder and permanent delete take `lockStorageOperation`.
   - Re-rooting a node takes `<nodeId>:` exclusively, which blocks every path lock on that node.
   - `lockStorageWrite` / `lockStorageMove` also take the node-wide quota lock unless the caller passes `withQuota: false`.
7. **Quota.** Quotas live on grants. Usage counts live files and recycled files, because recycled bytes stay on disk until they are purged. An overwrite is charged only the difference. Checks are serialized per node, and the quota lock is held until the `FileEntry` row is written. Upload init only pre-checks; finalization checks again under the lock.
8. **Deleting happens in two phases.**
   - A delete only marks index rows (`isDeleted`, `deleteBatchId`) and revokes the affected share links in the same transaction. The bytes stay on disk.
   - A recycled path or ancestor hides reads (`NotFoundError`) and blocks writes (`ConflictError`).
   - Permanent delete removes the bytes, then the rows and shares, then the version blobs.
   - Removing a node is an unmount: nothing is deleted on its disk, SFTP host, WebDAV server or Agent.
9. **Versions.**
   - The current body is snapshotted before every overwrite when possible. This is best-effort: a file over the size cap, or one that is missing, gets no snapshot.
   - Blobs are written with `flag: "wx"`.
   - Version rows cascade on delete but blob files do not, so purge them explicitly.
   - A restore verifies the blob checksum. It refuses when it cannot snapshot the current content first, unless the caller explicitly allows that.
10. **Credentials and transport.** SFTP always enforces a pinned host key (`enforceHostKeyPin: true`), and a server with no stored pin cannot be reached. WebDAV keeps `rejectUnauthorized: true`, connects only to the public address it resolved and pinned, and does not follow redirects.
11. **A write either recovers or reports an unknown outcome.**
    - Editor saves and single-shot uploads write the index row first and the bytes second. `reconcileBufferWrite` undoes the row only when it can prove the old state; otherwise it reports the outcome as uncertain.
    - Resumable uploads record the target (root and version) at init and compare it under the lock at finalization. When the outcome cannot be determined they throw `UploadOutcomeUnknownError` (409).
    - File-operation jobs are idempotent on `requestId`.
12. **Sync deletes nothing it cannot prove is gone.** It prunes only after a complete listing. An empty root listing never prunes a non-empty index. Only live rows with no versions and no children are pruned, and each is re-checked against its `updatedAt`.

## How to change it

- **Driver-specific behaviour.** Today it is a branch in `fs-backend.ts` / `file-content.ts` and wherever else the driver is compared. The target is a `StorageDriver` interface with capability flags in `src/lib/storage/drivers/`, the only place allowed to compare driver names. The ratchet `legacy.storageDriverBranches` (357 at its introduction) may only go down. When you touch a driver branch, move it behind that interface instead of adding another.
- **A new file operation** must check access with `assertStorageAccess`, take the locks from invariant 6, respect the recycle bin, snapshot a version before overwriting, and update the index while it holds the lock.

## Tests

- Unit tests in `src/lib/storage/__tests__/`: `path-utils`, `remote-containment.process` (real symlinks over SSH, Agent and LOCAL), `access-control`, `file-versions`, `ssh-credentials`, `sftp-node`, `webdav-security`, `archive-access-recycle`, `fs-backend.local`, `local-move-recovery`.
- Integration tests (run with `RUN_DATABASE_INTEGRATION_TESTS=1`):
  - `quota-overwrite`, `restore-capacity`, `upload-content-concurrency`, `resumable-finalization`, `checksum-follows-content`, `sftp-sync-prune`, `delete-node-media`, `default-node-race`, `archive-access`, `agent-file-queue`;
  - elsewhere: `src/lib/files/__tests__/listing-grants`, `src/lib/webdav/__tests__/move-copy-recycle`, `src/lib/share-link/__tests__/storage-root-rebind`, `src/lib/upload/__tests__/finalization-lease`.

## Known debt (do not copy)

- **Two per-driver adapters**, `fs-backend.ts` and `file-content.ts`. `createRemoteStorageClient` covers only WEBDAV and AGENT, and their `delete` signatures differ. `file-content.ts` opens SSH connections inline.
- **Driver comparisons** are spread across the domain and its callers: `service-nodes.ts` 35, `file-content.ts` 28, `fs-backend.ts` 26, `webdav/handler.ts` 11, `src/app/files/file-entry-utils.ts` 11, `files/copy-operation.ts` 8.
- **Path rules differ.** LOCAL refuses `..`, but `normalizeRemoteRelativePath` collapses `a/../b` to `b`.
- **Duplicates.** `isCaseInsensitiveStorageNode` is exported from `path-utils.ts` and copied in `access-control.ts`. There are two WebDAV config schemas: `schema.ts` uses `url`, `webdav-credentials.ts` uses `endpoint`.
- **Stale comments** in `service.ts` (call-site list), `fs-backend.ts` ("Other drivers throw") and `file-versions.ts` ("LOCAL + SFTP").
- **Misleading names.** `src/app/api/storage/local/route.ts` serves all four drivers. `src/app/api/storage/sftp-ops/route.ts` is 757 lines.
- **Mutual imports** with `auth`, `files`, `image-bed`, `job`, `media`, `settings`, `ssh`, `upload` and `workers` (`cycles.mutualPairs`). Do not add more.
- **Files over 500 lines**, capped by `size.oversizedFiles`: `service-nodes.ts`, `file-content.ts`, `service-entries.ts`, `file-versions.ts`, `offsite/s3-client.ts`, `access-control.ts`, `sftp-sync.ts`, `thumbnail-response.ts`, `fs-backend.ts`.
