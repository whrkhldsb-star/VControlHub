# Server domain (`src/lib/server`)

Read this before changing server profiles, ownership, Agent identity, connectivity, gateways or deletion. When you change an invariant, update this file in the same commit.

## What it owns

The managed `Server` and its endpoint, credentials, customer, lifecycle, Agent installation and `ServerAgentJob` delivery. A server id is also the root of access to storage, terminals, backup and command targets. Changing its endpoint or owner can change where previously authorized work runs.

| File | Owns |
|---|---|
| `service-profile-writes.ts`, `service-profile-input.ts`, `billing.ts` | Platform selection, policy tag authorization, write guards and billing validation |
| `service-profiles.ts`, `service-profiles-windows.ts`, `service-internals.ts` | Profile changes, endpoint validation, credential handling and preflight |
| `team-access.ts`, `service-profile-includes.ts` | Capability checks, scoped profile reads and endpoint predicates |
| `../ssh/lifecycle-lock.ts`, `transfer.ts`, `terminal-handover.ts` | Cross-process operation locks and ownership handover |
| `host-key-reverify.ts` | Explicit SSH host-key replacement on a profile and bound storage |
| `agent-service.ts` | Public named exports for the host Agent |
| `agent/constants.ts`, `agent/host-scripts.ts` | Timing, limits, capabilities and shared shell fragments |
| `agent/identity.ts`, `agent/heartbeat.ts` | Token rotation, pending activation, mode reset, liveness and metrics |
| `agent/install-slots.ts` | The typed `AgentInstallSlot` repository: staging, single-use consumption and discarding of pending credentials |
| `../command/agent-dispatch.ts`, `agent/job-claim.ts`, `agent/job-results.ts` | Command reservations, authorized dispatch, job leases, cancellation and results |
| `agent/python.ts`, `agent/powershell.ts`, `agent/self-update.ts` | Versioned host scripts and idle Linux updates |
| `agent/linux-install.ts`, `agent/windows-install.ts`, `agent/removal.ts` | SSH installation, Windows bootstrap and identity-bound cleanup |
| `service-direct-gateway.ts`, `direct-gateway-key.ts` | Direct access configuration and gateway key versions |
| `service-deletion-impact.ts`, `service-profile-deletion.ts` | Dependency checks, transactional removal and remote cleanup |

## Lifecycle

Callers use `agent-service.ts`. Modules inside `agent/` import their dependencies directly. The `tokenHash` and `installProof` helpers in `identity.ts` are private to this directory. Script versions live in `agent-version.ts`, host locks in `agent-lifecycle-scripts.ts` and transport timeouts in `../ssh/agent-transport.ts`.

Resolve customer and validate endpoint → preflight or pair an Agent → operate under the current identity → revalidate on changes → transfer or delete after checking dependencies. The Agent transport has its own lifecycle: `PENDING → CLAIMED → COMPLETED | FAILED`. `CANCELLED` without `completedAt` is a request to stop; the remote outcome is still unknown. A dispatch the hub refuses because the requester lost the right to run it is the only `FAILED` job no Agent claimed; `../ssh/agent-dispatch-denial.ts` alone writes and reads that outcome. The unified Agent's systemd units and Windows tasks, including the update and boot recovery units, come from `../agent-install/service-templates.ts`.

## Invariants

Every installer stages its candidate in the server's `AgentInstallSlot`: the unified installer and a Windows install command for 15 minutes, a script install over SSH for its activation window. A host has one slot; a new candidate supersedes every older one. The proof binds the installer kind, the candidate's token hash and the server's owner, endpoint and current identity. Staging and activation require an enabled server and live owner. While staged, the previous Agent may acknowledge or finish work but receives no new claims, and file Agents on the host take no new write. Authentication only verifies a candidate; its first valid heartbeat activates it. The candidate polls idle until every claimed job or cancellation has a final receipt, unless the previous Agent has been silent for `AGENT_FRESH_MS`: its installer stopped it, and its jobs keep an unknown outcome. A script install drains the running Agent before restarting it and gives up after 30 seconds of claimed work. Under the server row lock, recheck the owner, endpoint and previous identity, consume the proof and switch credentials atomically. Issuing a Windows install command never revokes the running Agent. Re-enabling a host keeps a native vch-agent; only script Agents are reinstalled. Transfer and management changes discard pending proofs. Pair file channels against the new identity after activation.

1. **Check both permission and resource access.** `assertServerTeamAccess` returns 401 without a session and 404 for missing, archived-customer or inaccessible servers. Choose `read`, `connect` or `manage` for the operation. An administrator with a selected customer is scoped to that customer. `serverProfileTeamWhere` additionally restricts customer profile changes to customer-added servers.
2. **Validate the address that will be used.** For customer input reject local literals, internal suffixes, failed or empty DNS answers and any blocked address. Pin a vetted public address when dialing customer-added hosts. Duplicate endpoint detection uses host, port and OS; serialize the check and write with `server-host` on the lowercased host. Linux uses the SSH port, Windows the RDP port for this identity.
3. **Do not forward saved credentials to a new endpoint.** Changing host, port or login for a Linux password profile requires the password again. Encrypt the new password and check SSH key ownership. Stop a managed gateway before repointing, and stop active file proxies before changing the endpoint or root. For host-key replacement, probe again and require the approved fingerprint to match the current result. Update the unchanged endpoint and bound storage pins in one transaction and invalidate node health.
4. **Fence operations against transfer and deletion.** Use the `server-delete` lifecycle lock. A shared operation cannot upgrade to exclusive. Nested work on the same server may reuse a sufficient lock. Hand a download stream to `holdServerLockForDownload` so returning a response does not release the lock before the stream ends or closes.
5. **Bind every Agent write to its identity.** Check `AGENT` mode and the authenticated token hash. A pending Linux installation proof expires, is single-use and binds the previous identity, owner and endpoint. Job claims, heartbeats and completions lock the matching server row `FOR SHARE` through the job transaction. A failed identity check ends the poll immediately with HTTP 401. Disabled servers and archived customers retain their pairing. Accept heartbeats and results while suspended and return HTTP 200 without work or updates. Only a verified idle script Agent may receive a script update. Bind both successful and failed latest-metric writes to the owner, endpoint and credential returned by the heartbeat update. `resetAgentForModeChange` clears credentials and observations, cancels pending work as never dispatched, and leaves claimed work unacknowledged.
6. **Never deliver twice.** Enqueue command attempts against the live reservation and server identity. At poll time reject expired pending jobs, recheck the request epoch and requester authority, and mark the running target `outcomeUnknown` in the claim transaction. Only an offline Agent or a successful cancellation of a still-pending job permits SSH fallback, and Windows commands are Agent-only. After claim, wait for a real result or cancellation acknowledgement. Lease expiry alone proves neither.
7. **Handover is a platform operation.** Recheck the previous owner, active destination, credential confirmation, gateways, keys and blockers under the server lock in a serializable transaction. Drain terminals. Revoke old pairings, rotate gateway identity, drop per-user server/storage grants and RDP tickets, move bound storage and metrics, and transfer VPS backup ownership to the administrator. A lost file-write receipt requires explicit confirmation that the old executor stopped.
8. **Recheck blockers on deletion.** Acquire the lifecycle lock before the host lock. Re-read the profile, proxies and dependencies inside the serializable transaction. Independently configured Agent drives survive with unknown health. Remove the remote gateway and Agent only after commit, using the old endpoint snapshot while the host lock is still held. Return `cleanupSkipped` when cleanup could not be confirmed. Write fences outlive the share they were claimed through; fences whose share is gone are cleared only through the audited `resolve-orphaned-file-fences` operation, after the operator confirms the old file Agent stopped and the digest of exactly those fences.
9. **Save the profile and billing atomically.** Normalize rental expiry, traffic allowance and counting mode before provisioning or persistence. Include the supplied columns in the same Linux or Windows server insert or guarded update, including direct writes without a storage transaction. Updates recheck the snapshot owner, endpoint and caller's profile scope. Omitted fields retain their values. Blank expiry and allowance clear the respective columns. Audit the saved changes and refresh affected pages after success.

## Tests

- `__tests__/team-access.test.ts`, `customer-host-address-blocking.test.ts`, `local-host-literal-and-dns-pinning.test.ts`, `host-key-retrust.test.ts` and `profile-ownership.integration.test.ts` cover scope and endpoint identity.
- `__tests__/billing.test.ts` and `../../app/servers/__tests__/profile-billing.test.ts` cover normalization and atomic form writes on both platforms.
- `__tests__/agent-version.test.ts` pins both generated script fingerprints. `__tests__/agent-service.test.ts` and `../../app/api/agent/v1/poll/__tests__/route.test.ts` cover credential rotation during a poll.
- `__tests__/agent-pending-live.integration.test.ts`, `agent-timeout-race.test.ts`, `expired-agent-backlog.test.ts`, `mode-switch.integration.test.ts`, `gateway-root-and-lifecycle-lock.test.ts`, `transfer.integration.test.ts` and `service-deletion-impact.test.ts` cover lifecycle races. `../__tests__/external-persisted-contracts.test.ts` fixes the Agent v1 route surface.

## Known debt (do not copy)

The `server-delete` namespace also fences ordinary operations and transfer. A second lock name would not coordinate with it. Agent jobs and durable queue jobs have distinct lease and cancellation rules; do not interpret an expired Agent lease as permission to retry.
