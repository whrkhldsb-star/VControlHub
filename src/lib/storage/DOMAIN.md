# Storage domain (`src/lib/storage`)

Read this before changing `src/lib/storage`, `src/lib/files`, `src/lib/webdav`, `src/app/api/storage` or `src/app/api/files`. When you change an invariant, update this file in the same commit.

## What it owns

Storage nodes (Prisma `StorageNode`, driver `LOCAL | SFTP | WEBDAV | AGENT`) and the file index over them (`FileEntry`): path safety, access and quota, locking, uploads, versions, the recycle bin and directory sync. `offsite/` is the S3 client used by backups. Nothing else in the domain imports it, and it imports nothing from the domain.

Outside this domain, import server operations from `@/lib/storage` and browser-safe metadata, helpers and types from `@/lib/storage/client`. Both entries name their exports explicitly. Within storage, import the owning module directly. The architecture gate caps each existing caller's imports of private modules, including `service.ts`.

| File | Owns |
|---|---|
| `path-utils.ts`, `managed-path.ts`, `open-local-file.ts` | LOCAL path validation and containment; opening a file and checking what was opened |
| `remote-containment.ts`, `remote-path.ts`, `sftp-node.ts` | SFTP containment, credentials and host-key pin (resolved by `src/lib/ssh/sftp-credentials.ts`), team-scoped node loading |
| `agent-file-client.ts`, `agent-file-queue.ts`, `webdav-client.ts` | AGENT and WebDAV clients (`createRemoteStorageClient`) |
| `drivers/capabilities.ts`, `drivers/index.ts` | Browser-safe driver metadata and the server registry for node-bound `StorageDriver` implementations |
| `fs-backend.ts`, `file-content.ts` | Backing-object and content entry points, including node loading and download routes |
| `access-control.ts`, `quota-policy.ts`, `readable-scope.ts` | The authorization gate, path grants, quota, listing scope |
| `mutation-lock.ts`, `operation-lock.ts`, `file-overwrite-lock.ts` | Advisory-lock rules |
| `archive-access.ts`, `recycled-backing.ts`, `recycled-parking.ts`, `file-versions.ts` | Recycle bin, a recycled object stepping aside, permanent purge; version snapshots, restore, retention |
| `resumable-upload.ts`, `upload-target.ts`, `file-write-index.ts`, `reconcile-buffer-write.ts` | Upload finalization; index-first writes with rollback |
| `sync-reconcile.ts`, `local-sync.ts`, `sftp-sync.ts`, `webdav-sync.ts` | Directory sync into the index |
| `service-nodes.ts`, `service-entries.ts` | Node CRUD, re-root and unmount; index entries |

## StorageDriver contract

- Browser callers import `storageDriverCapabilities` and `isStorageDriverName` from `@/lib/storage/client`. These are serializable defaults for the configured driver. The server registry imports filesystem, SSH and database code and also runs in standalone workers.
- For I/O call `getStorageDriver(node)` after loading the authorized node. Keep the result within the operation. Its `capabilities` describe the effective transport. A server with Agent management and usable SSH credentials uses SSH. Only resolved Agent-only credentials select the bounded Linux command transport. That transport keeps SFTP paths, root checks, weak size/mtime versions and download route. A paired AGENT node uses its own root identity, versioned chunks and publication protocol.
- Drivers own containment, transport credentials, health probes, file operations and publication. Callers own authorization, locks, quota, the index and the recovery journal. `stat` returns null for confirmed absence and propagates other failures. `stream` takes an inclusive range, reports the full size (null for a full WebDAV read without verified length) and transfers cleanup to the caller through `close()`. Recovery moves refuse occupied destinations.
- Use `publish` for a staged local source. An omitted `expectedVersion` selects normal backend behaviour, null requires an absent destination, and a string pins the recorded version. LOCAL verifies the moved object's identity. SFTP checks weak metadata before rename and can restore a backup when POSIX rename is unavailable. WebDAV uses destination ETags for replacement. The file Agent checks a version at publish time. A raw backing write provides none of these caller-supplied conditions.
- Preserve `guard.signal` through streaming and `guard.assertHeld` through the publication handoff. Await `beforePublish` immediately before the first public mutation and recheck ownership afterwards. `onPublished` reports a confirmed create or replacement. `onVersion` can describe the stage and never proves publication. A same-filesystem LOCAL publish can consume the supplied source.
- WebDAV DELETE is the file manager's delete (`executeDeleteFile`): it goes to the recycle bin, and an `If-Match` or `If-None-Match` is checked in its `beforeDelete`, under the delete's path locks. `renameIfVersion` and `renameIdentity` have no caller left.

## Invariants

1. **LOCAL paths stay inside the node.** Every LOCAL disk access resolves its path with `resolveStoragePathWithinBase` (directly or through `resolveManagedLocalPath` / `resolveManagedLocalEntryPath`). It refuses `.` and `..` segments and any symlink hop below the node root. Reads use `openManagedLocalFile` to verify the opened handle's real path. Windows batch reads can also use `pinLocalArchiveDirectory` and its `openChild` for a single name at a time. This holds the parent chain against replacement and checks the opened file's identity against a non-following lookup before reading.
2. **Remote paths stay inside the node.** SFTP calls use the path returned by `resolveStorageRemotePath`, which refuses a target whose real path leaves the node root. That check and the operation after it are separate SFTP requests; the race is documented in `remote-containment.ts`. WebDAV refuses `.` and `..` segments. AGENT refuses `.vch-*` names.
3. **One authorization gate.** Every read, write or delete goes through `assertStorageAccess`, or `lockStorageWriteAccess` for writes. It checks, in order: the role permission (`storage:read`, `storage:write` or `storage:delete`); that the session's active customer can see the node (`activeCustomerTeamWhere`); then path grants. Node loaders filter by customer only when given a session. That stops id guessing but is not authorization.
4. **Path grants narrow access; they never widen it.** Global managers and `storage:manage-node` skip grants. A user with no grant rows on a node gets their role's permissions on the whole node. Every listing query (page, count and facets) applies the readable scope from `readable-scope.ts`.
5. **Customer roots.** A LOCAL node created by anyone but a global manager must sit under `<storage root>/teams/<teamId>` (`service-nodes.ts`). An SFTP node must be bound to a server, and its credentials come from a server of the same customer.
   The first LOCAL probe may create a missing default customer root only at the exact generated path, before any successful check and with no indexed or recycled entries. Opening that root waits for the probe before scanning. Missing custom or previously used roots remain health failures.
6. **Locks.**
   - Path locks are advisory locks on the lower-cased `<nodeId>:<path>`, held exclusive, with every ancestor up to `<nodeId>:` held shared (`storagePathLockIds`).
   - `lockStorageMutation` takes them all in one transaction on a dedicated connection (namespaces `storage-file-operation`, `storage-quota`, `storage-editable`), in sorted order, and releases them by rollback.
   - An unexpected PostgreSQL connection error or end aborts the lock's `signal`. A successful `lockStorageWriteAccess` exposes that same signal and `assertHeld()`, including for users without quotas. Check ownership after staging, immediately before publishing bytes or handing off an Agent call, and inside the transaction that writes the index. Release the guard in `finally`.
   - Overwrites take the path lock. Delete, move, copy, new folder and permanent delete take `lockStorageOperation`.
   - Re-rooting a node takes `<nodeId>:` exclusively, which blocks every path lock on that node.
   - `lockStorageWrite` / `lockStorageMove` also take the node-wide quota lock unless the caller passes `withQuota: false`.
   - An overwrite move keeps both subtrees locked through copying and recycling. Take the node-wide quota lock on that same connection only for sessions with quota-bearing grants. Reuse the locks for each destination write and the source delete. If source membership, versions, indexed identities or ownership change after copying, retain the source for reconciliation.
   - Queued copies, moves and deletes lock the current job attempt inside the index or recycle transaction. Check the attempt before publishing copied bytes or renaming. An ordinary move can compensate only while the source index binding and storage locks are intact. A busy retry reloads the owner's permissions before it can change any files.
   - Verify the backing object's type before merging or replacing it. A file backup must never be a directory, even if the index calls the target a file.
7. **Quota.** Quotas live on grants. Usage counts live files and recycled files, because recycled bytes stay on disk until they are purged. An overwrite is charged only the difference. Checks are serialized per node, and the quota lock is held until the `FileEntry` row is written. Upload init only pre-checks; finalization checks again under the lock.
8. **Deleting happens in two phases.**
   - A delete only marks index rows (`isDeleted`, `deleteBatchId`) and revokes the affected share links in the same transaction. The bytes stay on disk.
   - A batch is what restores and purges together. A WebDAV DELETE of a folder takes into the folder's batch the batches below it that the same account deleted in the ten minutes before (`joinRecentDeletesBelow`, from their `storage.file_delete` records), except one holding an object that stepped aside: clients take a folder apart file by file first.
   - A recycled path or ancestor hides reads (`NotFoundError`) and blocks writes (`ConflictError` carrying the id of the entry the bin lists).
   - A write that creates exactly a recycled path calls `assertNotRecycled(…, "create")` while it holds that path's lock. The recycled object then steps aside (`recycled-parking.ts`): its bytes move to `<parent>/.vcontrolhub-recycled-<row id>` in the same root, a staging name that listings, sync, search, WebDAV and archives skip; its rows follow by prefix in one transaction that stays open across the driver's rename; the root row keeps the name it had in `recycledFromName`; `updatedAt` is not touched, because the bin shows it as the time of the delete and restore and purge compare it. Uploads, new folders, renames, moves, copies, gunzip, direct downloads, compress and WebDAV PUT, MKCOL, COPY and MOVE go through it.
   - What still refuses: a recycled folder above the path (the writer and its siblings hold that folder's lock shared, so it cannot be taken exclusively); an object that no longer is the one deleted (LOCAL version, Agent version where the delete saw it, the kind on SFTP and WebDAV); two case spellings of one name; live rows under a recycled folder; a rename the driver refuses; on LOCAL, an object found at neither name while the storage root is another one than at the delete (a disk that is not mounted).
   - Bytes move before the commit. If the process ends between the two, the row still names the old path and the bytes lie under the hidden name made from its id: the next create at that path finds them there and only records the move. A failure inside the transaction moves the bytes back; a failed commit does not, since it may have committed.
   - Restore first brings such an object back to where the person last saw it, or beside it as "name (2)" when that place is taken (a recycled occupant steps aside instead), as an ordinary bin entry, and then restores it as before. Its rows' paths are rewritten under both path locks. A row that still lies under a hidden name is never made live (`restoreFileEntry` refuses it), and what a recycled folder holds is restored with that folder only. Purge deletes the bytes where the row says and refuses when the row moved while its locks were being taken. Quota, versions, shares and bin retention follow the rows and are unchanged.
   - Permanent delete removes the bytes, then the rows and shares, then the version blobs.
   - Removing a node is an unmount: nothing is deleted on its disk, SFTP host, WebDAV server or Agent.
9. **Versions.**
   - The current body is snapshotted before every overwrite when possible. This is best-effort: a file over the size cap, or one that is missing, gets no snapshot.
   - Blobs are written with `flag: "wx"`.
   - Version rows cascade on delete but blob files do not, so purge them explicitly.
   - A restore verifies the blob checksum. It refuses when it cannot snapshot the current content first, unless the caller explicitly allows that.
10. **Credentials and transport.** SFTP always enforces a pinned host key (`enforceHostKeyPin: true`), and a server with no stored pin cannot be reached. WebDAV keeps `rejectUnauthorized: true`, connects only to the public address it resolved and pinned, and does not follow redirects.
11. **A write either recovers or reports an unknown outcome.**
    - Editor saves keep the index update in a transaction through the local rename. A refused rename rolls the transaction back. For single-shot uploads, `reconcileBufferWrite` undoes the row only when it can prove the old state.
    - A create-only upload refuses both an indexed path and an unindexed backing object. Below 5 MiB the form sends `ifExists=fail`. At 5 MiB and above, init binds `refuseExisting` to the server's target journal along with the root and version. Completion rechecks both stores under the lock and uses the backend's absent-target condition. A resumed session retains its original policy.
    - The finalization lease and the storage mutation lock must both be valid. Each backend journals the write immediately before publication. A proven lock refusal before publication returns the session to `UPLOADING` with its binding and acknowledged chunks. After a possible publication, loss of ownership or failure of the index transaction requires review. Keep the checksum, target, and chunk references and return HTTP 409 `UPLOAD_OUTCOME_UNKNOWN`.
    - The browser automatically retries completion only for HTTP 409 `UPLOAD_FINALIZATION_BUSY`. “Upload again” first checks the saved session. A completed session succeeds, a live finalizer keeps its fingerprint, and an explicit retry of a failed recovery session opens a new session while the server retains the original evidence.
    - File-operation jobs are idempotent on `requestId`.
    - A paired file Agent on a disabled server or archived customer can submit receipts during suspension. Its polls return HTTP 200 with an empty queue and callers cannot open the channel.
    - A completed receipt remains valid during suspension while the share identity matches. A timed-out write has an unknown outcome unless the queue proves it was never claimed or returns a receipt. Each unresolved write counts once across the call and its logged fence in `agent_file_write_fences`, which outlives the share it was claimed through. While the server has a staged Agent credential handover, no new write is queued or claimed, read in a statement that starts after the server row lock is held; claimed writes may still finish, and the handover waits for their receipts. Pairing requires confirmation of the same share's exact outstanding write set under the server lock. Transfer can recover all shares after confirmation that the old executor stopped. Fences whose share is gone are recovered server-wide only after the same confirmation of their exact set. A confirmed recovery clears exactly the writes it confirmed: unmounting a share locks only its node, so its fences can become orphaned after the review. A cleanup failure never replaces a write outcome that is already known. Record the critical audit in the recovery transaction. Unresolved writes block server deletion.
12. **Sync deletes nothing it cannot prove is gone.** SFTP workers stop scanning and writing when the job lease is lost. It prunes only after a complete listing. An empty root listing never prunes a non-empty index. Only live rows with no versions and no children are pruned, and each is re-checked against its `updatedAt`.
13. **A copy or move to another node publishes only compared files, and a move recycles only what fully arrived.**
    - `files/transfer-operation.ts` shares the copy within a node's root choice, conflict policies, item loop and index writes (`copy-operation.ts`, `copy-items.ts`); only its file writer differs (`transfer-items.ts`). Driver differences come from the effective capabilities.
    - Each file streams from the source driver into a stage named `.vch-transfers-*`: beside the destination on a filesystem node (publishing it is a rename), otherwise in the platform's upload temp folder, after `reserveUploadAssembly` accounted for its size alongside uploads. A command-Agent SFTP transport carries at most `AGENT_FILE_MAX_BYTES` per file, on either end.
    - Before the target driver's `publish` (a new name with `expectedVersion: null`) the counted bytes, the size the driver reported, the source's size and mtime after the read and the index checksum, where one is known, must agree. The target row records the SHA-256 of what was read.
    - The source's and the target's operation locks are taken in node-id order (`transferLockOrder`). A moved folder is indexed before they are taken; `captureMoveSource` fixes its members, and `executeDeleteFile` with `replacement` recycles them only after every item arrived (`moveAfterCopy`). Nothing of a source is deleted for good.
    - Such a job has three attempts. A takeover continues into the root recorded before the first byte, compares each file this job indexed since then with a new read of its source instead of writing it again, and first removes the stage its predecessor left (named after the job and the destination).
14. **The hub issues every direct download.** A node's `directAccessMode` applies to downloads only. Previews, thumbnails, inline reads and the editor always use the relay routes. Only `resolveDirectAccessPayload` signs a gateway link, after the same customer scope, `assertStorageAccess` and recycle-bin check as the relay, and after the gateway has confirmed that file. The browser requests the same-site route `/api/storage/direct-access`; it never builds a gateway address or follows one stored on an entry. An authorized download that cannot be served directly is redirected to the relay.

## How to change it

- **Driver-specific behaviour.** Add the capability metadata, implementation and registry entry in `drivers/`. Compare driver names only there: a lint rule refuses it elsewhere.
- **A new file operation** must check access with `assertStorageAccess`, take the locks from invariant 6, respect the recycle bin, snapshot a version before overwriting, and update the index while it holds the lock.

## Tests

- `drivers/__tests__/drivers.test.ts` exercises the shared contract across all four drivers and both SFTP transports.
- `src/app/api/storage/direct-access/__tests__/attachment-download.test.ts` compares the issuing route with the relay on refusals and covers every fallback to the relay; `src/app/files/__tests__/download-direct-access-routing.test.tsx` covers the three download entry points.
- Unit tests in `src/lib/storage/__tests__/`: `path-utils`, `remote-containment.process` (real symlinks over SSH, Agent and LOCAL), `access-control`, `file-versions`, `ssh-credentials`, `sftp-node`, `webdav-security`, `archive-access-recycle`, `fs-backend.local`, `local-move-recovery`.
- `src/lib/files/__tests__/transfer-plan.test.ts` covers the lock order, staging, the comparison and the order of a move to another node.
- Integration tests (run with `RUN_DATABASE_INTEGRATION_TESTS=1`):
  - `recycled-object-steps-aside`, `quota-overwrite`, `restore-capacity`, `upload-content-concurrency`, `resumable-finalization` (including actual PostgreSQL disconnects before and after publication), `checksum-follows-content`, `sftp-sync-prune`, `delete-node-media`, `default-node-race`, `archive-access`, `agent-file-queue`;
  - elsewhere: `src/lib/files/__tests__/transfer-between-nodes` (two LOCAL nodes) and `transfer-sftp-node` (the in-process SFTP server, POSIX only), `src/lib/files/__tests__/listing-grants`, `src/lib/webdav/__tests__/move-copy-recycle`, `src/lib/share-link/__tests__/storage-root-rebind`, `src/lib/upload/__tests__/finalization-lease`.

## Known debt (do not copy)

- **Path rules differ.** LOCAL refuses `..`, but `normalizeRemoteRelativePath` collapses `a/../b` to `b`.
- **Duplicates.** The WebDAV config schemas use `url` in `schema.ts` and `endpoint` in `webdav-credentials.ts`.
- **Misleading name.** `src/app/api/storage/local/route.ts` serves all four drivers.
- **Files over 500 lines** are capped by `size.oversizedFiles` in `scripts/arch-check-baseline.json`.
