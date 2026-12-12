# PostgreSQL connection budget

One production web process, one worker and one `ssh-ws-proxy` can use **83 connections plus concurrent download publications** at default settings. With Redis the figure is **81 plus publications**. These are peak allowances for the three runtimes started by `docker-entrypoint.sh` or the corresponding systemd units. All pools open connections on demand.

## Pool limits

Use each process's own settings. In [env.ts](../config/env.ts), `S = DB_POOL_SIZE` defaults to 10, `C = DB_CONNECTION_LIMIT` to 10 and `DB_POOL_IDLE_TIMEOUT_MS` to 30,000 ms.

| Pool | Maximum per instance | Default | What occupies a slot |
| --- | --- | ---: | --- |
| Prisma (`P`) · [db.ts](../db.ts), [pg-adapter.ts](pg-adapter.ts) | `min(pool_max ?? S, connection_limit ?? C)` | 10 | Ordinary queries, interactive transactions and `pg_notify` |
| Session advisory locks (`A`) · [advisory-lock.ts](../concurrency/advisory-lock.ts) | `max(4, min(S, 12))` | 10 | One checked-out client per acquisition, including waits, through unlock |
| Storage mutations (`M`) · [mutation-lock.ts](../storage/mutation-lock.ts) | `max(1, min(S, 10))` | 10 | One client per move or write, from checkout through rollback and release |

The URL parameters in `DATABASE_URL` override their respective Prisma inputs independently. Both sizes must be positive safe integers. `pool_idle_timeout` overrides the Prisma idle timeout in milliseconds and accepts zero. Both lock pools use the environment idle timeout and a 10 s connection timeout. They strip all three URL parameters. Reducing `DB_CONNECTION_LIMIT` alone affects only Prisma. Lowering `DB_POOL_SIZE` below four still leaves four advisory slots.

Prisma and the advisory pool are process globals. Storage uses a module singleton. Budget one storage pool per independently loaded copy that executes mutations. A single lock call can cover several paths or ancestors on one client. Transaction helpers such as `lockForTransaction(tx, …)` use the caller's connection. Storage's transaction locks are already counted in `M`. Metadata and authorization queries during a lock can still require `P` at the same time.

## Dedicated clients outside the pools

- **Notification bus.** With a database URL and no `REDIS_URL`, each subscribing process opens one client for `LISTEN vch_notifications`. The web socket server and the proxy subscribe, including the proxy's sign-out handler. The worker publishes through Prisma. Redis or local mode costs zero PostgreSQL listeners. [Bus](../ws/notification-bus.ts) · [Web subscription](../ws/notification-ws.ts) · [Proxy subscription](../../ssh-ws-proxy.ts)
- **Terminal handover.** The first terminal registration opens one client per proxy. It shares `LISTEN vch_terminal_handover` and session-level shared advisory locks across SSH, detached shells and RDP. Registration briefly takes a server lifecycle lock from `A`. Draining sends a notification on a separate Prisma connection while the caller holds its transaction, so allow two simultaneous Prisma slots for this path. [Registry](../server/terminal-handover.ts) · [Lifecycle lock](../server/lifecycle-lock.ts) · [RDP registration](../rdp/tickets.ts)
- **Download publication.** Each concurrent `lockDownloadPublication` opens one standalone `pg.Client` for the quota and path locks until `end()`. Count waiters as well as holders. Its 10 s connect and 30 s lock timeouts bound individual waits. There is no shared publication pool or deployment-wide concurrency limit. [Publication lock](../downloads/publication-lock.ts)

The standard worker can have **five** publication clients in flight. Three execution slots each publish one file at a time. An independent direct-progress tick and the maintenance sweep can each reconcile one more file concurrently. Both scans loop over rows sequentially. The progress batch size of four is a row count. [Execution worker](../downloads/execution-worker.ts) · [Poller](../job/poll.ts) · [Relay loop](../downloads/execution.ts) · [Reconciler](../downloads/reconcile.ts) · [Maintenance](../composition/maintenance-worker.ts)

Web refresh and cancellation can also finish direct downloads. Include the peak number of simultaneous web publication attempts, even for the same destination. The worker's three execution slots do not bound these requests. [Refresh](../../app/api/downloads/route-patch.ts) · [Cancellation](../../app/api/downloads/route-delete.ts) · [Direct publication](../downloads/direct-publication.ts)

## Deployment arithmetic

The table assumes one copy of each applicable pool, a PostgreSQL notification bus, an active terminal registry and production workers running separately from web. The proxy uses Prisma and server lifecycle locks. Its SSH and RDP paths perform no storage mutations or download publication.

| Process | P | A | M | Bus | Terminal | Default peak including publications |
| --- | ---: | ---: | ---: | ---: | ---: | --- |
| Web | 10 | 10 | 10 | 1 | 0 | 31 + simultaneous web publications |
| Worker | 10 | 10 | 10 | 0 | 0 | 30 + up to 5 = 35 |
| ssh-ws-proxy | 10 | 10 | 0 | 1 | 1 | 22 |
| One of each | 30 | 30 | 20 | 2 | 1 | **88 + simultaneous web publications** at full worker load |

For identical settings, let `W`, `K` and `X` count web, worker and proxy processes, `B` be 1 for PostgreSQL notifications and 0 otherwise, and `D` count all simultaneous publication clients across web and workers. Include overlapping replicas during rollout.

```text
app peak = (W + K + X) × (P + A) + (W + K) × M + (W + X) × B + X + D
         = 31W + 30K + 22X + D     (default settings, PostgreSQL bus)
```

Sum rows individually for mixed settings. Count in-process worker jobs against the hosting process's pools and add their publication demand. If another runtime begins using storage mutations, add `M` for it. Reserving all three default pools in all three processes would budget `90 + 3 + D = 93 + D`.

## Tuning invariants

1. Keep `app peak + other clients + headroom <= max_connections - superuser_reserved_connections - reserved_connections` for ordinary roles. Include migrations, backups, monitoring, operator sessions, other applications and temporary reconnect overlap. Check the server's actual limits and any lower role or database limits.
2. PostgreSQL 16 defaults give `100 - 3 - 0 = 97` ordinary slots. At full worker load, 88 leaves 12 of 100 total and **9 ordinary slots** for web publications, other clients and headroom combined. Ten simultaneous web publications would bring demand to 98 before other clients. A finite deployment ceiling requires a bound on web publication concurrency.
3. For example, with one of each process, `DB_POOL_SIZE=8`, `DB_CONNECTION_LIMIT=8`, no URL overrides and PostgreSQL notifications, the fixed allowance is `3 × 8 + 3 × 8 + 2 × 8 + 3 = 67`. Five worker and ten web publications make 82, leaving 15 ordinary slots. Recalculate before increasing replicas, job concurrency or pool sizes. Shorter idle timeouts only reclaim idle sessions.
4. Keep session advisory locks and both `LISTEN` clients on session-affine connections. The publication client also holds session locks. A transaction-pooling proxy can change backends between statements.

Check capacity and current client use on the target PostgreSQL server.

```sql
SELECT name, setting FROM pg_settings
WHERE name IN ('max_connections', 'superuser_reserved_connections', 'reserved_connections');

SELECT datname, usename, application_name, state, count(*) AS connections
FROM pg_stat_activity
WHERE backend_type = 'client backend'
GROUP BY datname, usename, application_name, state
ORDER BY connections DESC;
```
