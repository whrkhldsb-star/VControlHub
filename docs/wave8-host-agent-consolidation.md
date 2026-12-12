# Wave 8B · Unified Go host Agent

**Proposed implementation.** Ship one outbound HTTPS client, `vch-agent`, for Linux and Windows. A host can run management only, files only, or both. Each channel has its own credential, polling loop, deadline, backoff and durable state. File transfers must leave the command heartbeat runnable.

## Module and packaging

Keep the Go 1.25 module `vcontrolhub/agent-files` in `agent-files/`. Move the existing file implementation and its tests together so both deployment modes use the same filesystem code.

| Proposed path under `agent-files/` | Responsibility |
|---|---|
| `cmd/vch-agent/` | Parse `-config`, acquire the instance lock, supervise channel lifetimes and handle service shutdown |
| `internal/config/`, `internal/transport/` | Validate config and permissions, bound HTTPS requests and responses, reject redirects, redact secrets |
| `internal/control/`, `internal/metrics/`, `internal/exec/` | Poll, collect monitor sections and host facts, supervise commands using OS-specific implementations |
| `internal/files/` | Existing rooted filesystem, platform checks, transfer staging, executor lock and receipt journal |
| `internal/state/`, `internal/update/` | Atomic persistence, signed release verification and service handover |

Build with `CGO_ENABLED=0` and `-trimpath` for Linux and Windows on amd64 and arm64. Publish `vch-agent-<os>-<arch>[.exe]` plus the signed release manifest. Use systemd on Linux and a Windows service on Windows. Keep files-only installs under a dedicated low-privilege account. Where the two channels need different OS privileges, run the same binary as two services with separate configs.

Stage an opt-in migration under the existing install lock. Drain the old executor and replay its pending receipts before switching services. Preserve the install identity and file journals. A rotated management credential requires fresh file pairings. Require a successful authenticated poll before retiring the old installation. Keep Python 1.5.8, PowerShell 1.5.6, Windows bootstrap and existing `vch-files` releases usable during rollout.

## Configuration v2

```json
{
  "version": 2,
  "hub": "https://hub.example.com",
  "control": { "token": "vca_<serverId>_<secret>" },
  "files": [
    { "token": "vcf_<shareId>_<secret>", "root": "/srv/backups", "writable": false }
  ]
}
```

Require an HTTPS origin and at least one channel. Each file pairing has its own existing absolute subdirectory and defaults to read-only. Accept the current unversioned `{hub,token,root,writable}` input as a single files-only pairing. Reject unknown versions, unknown fields, duplicate pairings and credentials in the wrong channel. Store config and control state outside all shared roots, with owner-only permissions on Linux or a restricted service ACL on Windows. Keep secrets out of arguments, logs and child environments.

## Existing v1 wire contracts

Send UTF-8 JSON via POST with `Authorization: Bearer <channel-token>`. Treat HTTP 401 as revocation. Stop that executor immediately and quarantine its pending state under the old credential. Back off with jitter on transport errors, 403, 429 and 5xx, honoring `Retry-After` when present. Only a valid HTTP 200 reply acknowledges a submitted receipt.

### Management · `/api/agent/v1/poll`

- Send `version` (up to 64 characters), `capabilities: ["metrics","command"]`, optional `metricsRaw` (the hub's section format, up to 64,000 characters every 60 seconds) and optional `error` (1,000 characters). The v1 `self-update`, `updateFailed` and `update: {version,script}` exchange belongs to Python. Go ignores script offers and omits that capability.
- A reply contains `pollAfterMs` and `job: null` or `job: {id,command,timeoutMs}`. Idle polls normally wait 5 seconds. Run one command at a time. Every 20 seconds send `heartbeatJobId` to renew its 30-second lease, including metrics when due. The reply carries `cancelled` and `job: null`. A failed result or heartbeat identity fence ends the poll with 401.
- Return `result: {jobId,stdout,stderr,exitCode}`. Fit stdout and stderr within 8,388,608 and 1,048,576 characters respectively and the complete encoded request within 10 MiB. Use integer exit codes from −1 through 255. A result poll may deliver the next job. Send `stopping: true` to flush a result during shutdown or recovery without claiming work.

### Files · `/api/agent/v1/files`

- Send `{rootIdentity,writable,deliveryVersion:2,receipt?}`. Preserve `rootIdentity` as `v2:` plus lowercase SHA-256 hex over the token, hostname, resolved root and platform directory ID joined by NUL bytes. The hub binds each pairing to its first root identity, team and management credential.
- The reply is `{job:null}` or `{job:{id,remainingMs,operation}}`. Set the local deadline from poll start plus `remainingMs`. The 15-second delivery lease permits redelivery of the same ID. Keep the existing operations and payloads for stat, list, read, checksum, resumable upload, publish, copy, rename and directory changes.
- Return `receipt: {id,result}` with required nonnegative `offset` in `result`, plus applicable `entry`, `entries`, `data`, `digest` or `error`. Preserve the 2 MiB body limit, 1 MiB chunks before base64 encoding, SHA-256 verification and 8,192-entry listing bound. Errors are `missing`, `exists`, `denied`, `changed`, `invalid`, `io` or `unknown`.

## Execution and crash recovery

1. Lock each executor and namespace its state by hub, channel and credential digest. Persist a job intent before side effects. Write the terminal receipt to a private temporary file, flush, atomically replace and sync the containing directory or equivalent platform metadata. Replay it after restart or a lost response. Clear the pending pointer only after acknowledgement. Suppress duplicate execution by job ID.
2. An unfinished command intent leaves the outcome unknown. Preserve it for reconciliation and prevent automatic rerun or SSH fallback. Lease expiry requests cancellation. Only a confirmed stop can acknowledge it. Preserve the existing per-pairing `.vch-transfers-*` writer lock, pinned directory checks and durable markers. For a file write with intent but no terminal record, send `{offset:0,error:"unknown"}` and retain the hub's write fence.
3. Use a monotonic command deadline, drain both pipes concurrently with bounded capture, and cap the wait for inherited pipes after normal shell exit. Use Bash or sh on Linux and UTF-8 `cmd.exe` on Windows. On timeout, cancellation, service stop or management 401, terminate the process tree. On Linux signal the dedicated process group with TERM then KILL after a bounded grace. On Windows assign the suspended child to a Job Object before resuming it and terminate the job on cancellation. Reap before reporting timeout (124), cancellation (130) or service stop (143). Revocation ends transmission under that token.

## Ed25519 signing and anti-rollback

Sign the exact UTF-8 manifest bytes offline with Ed25519 and publish a detached signature. Include format, product, channel, key ID, release version, monotonic sequence, expiry and one artifact per OS/architecture with name, byte count and SHA-256. Pin trusted public keys in the installer and Agent. Authorize key rotation through an already trusted key. Fetch release assets over HTTPS without channel credentials.

Verify the signature, product, channel, expiry, platform and sequence before staging. Reject sequences at or below the durable high-water mark for that product and channel. Verify size and digest before execution. Drain both channels, persist a pending upgrade record and swap binaries atomically under the install lock. A helper handles replacement of a running Windows executable. Commit the new high-water mark after health checks. On failure or interrupted handover, restore only the recorded last healthy binary. Publish intentional reversions under a higher signed sequence.

## Go execution gates

1. With Go 1.25 or newer installed, run `go version`, `go mod verify`, `gofmt -l .` (empty output), `go vet ./...` and `go test ./...` in `agent-files/` on Linux and Windows. Run `go test -race ./...` on supported native runners with cgo enabled.
2. Run `go build -trimpath -o <artifact> ./cmd/vch-agent` with `CGO_ENABLED=0` for each release `GOOS` and `GOARCH` pair. Exercise native service start, upgrade, failed activation recovery, shutdown, child-tree termination and bounded output on both operating systems.
3. Run both v1 route suites and server Agent tests, including the legacy script fingerprints. Against a disposable PostgreSQL test database, set `RUN_DATABASE_INTEGRATION_TESTS=1` and `VCH_TEST_FILE_AGENT` to the native binary for the file queue and transfer integration suites. Exercise v1 config migration and v2 dual-channel polling under load.
4. Inject credential rotation, lost acknowledgements, duplicate delivery and crashes around every journal transition. Verify receipt replay and persistent unknown-write fences. Reject tampered, expired, wrong-target and rolled-back releases before enabling automated updates.
