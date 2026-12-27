# PostgreSQL connection budget

One production web process, one worker and one `ssh-ws-proxy` open at most **73 connections** at default settings, 71 with Redis. `peakConnections()` in [connection-budget.ts](connection-budget.ts) computes the figure for the installation's own settings, and the platform health page compares it with what PostgreSQL grants. All pools open connections on demand: this is the peak, not the everyday number.

## Pool limits

Use each process's own settings. In [env.ts](../config/env.ts), `S = DB_POOL_SIZE` defaults to 10 (to 5 in `ssh-ws-proxy`, which asks the database when a connection opens and not for every request), `C = DB_CONNECTION_LIMIT` to 10 and `DB_POOL_IDLE_TIMEOUT_MS` to 30,000 ms.

| Pool | Maximum per process | Default | What occupies a slot |
| --- | --- | ---: | --- |
| Prisma (`P`) · [index.ts](index.ts), [pg-adapter.ts](pg-adapter.ts) | `min(pool_max ?? S, connection_limit ?? C)` | 10 | Ordinary queries, interactive transactions and `pg_notify` |
| Named locks (`A`) · [lock-pools.ts](lock-pools.ts), used by [advisory-lock.ts](../concurrency/advisory-lock.ts) | `max(4, min(S, 12))` | 10 | One checked-out client per acquisition, including waits, through unlock |
| Storage changes (`M`) · [lock-pools.ts](lock-pools.ts), used by [mutation-lock.ts](../storage/mutation-lock.ts) | `max(2, min(S, 10))` | 10 | One client per move, write or published download, from checkout through rollback and release. A cross-node move holds both subtrees on that client. |

The URL parameters in `DATABASE_URL` override their respective Prisma inputs independently. Both sizes must be positive safe integers. `pool_idle_timeout` overrides the Prisma idle timeout in milliseconds and accepts zero. Both lock pools use the environment idle timeout and a 10 s connection timeout, and leave all three URL parameters out. Reducing `DB_CONNECTION_LIMIT` alone affects only Prisma. Lowering `DB_POOL_SIZE` below four still leaves four slots for named locks, and two for storage changes.

All pools are process globals, however many bundles load their modules. A single lock call can cover several paths or ancestors on one client: take them together. A holder that asks the storage pool for a second client can find every slot with holders that wait like itself. Transaction helpers such as `lockForTransaction(tx, …)` use the caller's connection. Metadata and authorization queries during a lock can still require `P` at the same time.

Prisma sessions use UTC, disable JIT and put the configured application schema first in `search_path` so model queries and raw SQL use the same tables. If `DATABASE_URL` supplies its own PostgreSQL `options`, the server processes them at startup. The pool then sets these three values once per connection before the caller's `onConnect` hook.

Each Prisma transaction sends its statements to its one PostgreSQL client in submission order, including split writes and relation reads. A failed statement still lets a rollback or savepoint recovery proceed. The adapter stops accepting statements as soon as Prisma asks to commit or roll back, even if an earlier statement still waits for a lock. It issues the terminal SQL after those statements settle and then releases the connection. This keeps the remaining steps of a timed-out nested write out of autocommit. Separate transactions and pool queries can run concurrently.

For a deadline on PostgreSQL execution, set `statement_timeout` in milliseconds in `DATABASE_URL`. The server cancels the statement, then the client can roll back and reuse the connection. The driver's `query_timeout` ends a client wait while the statement may still be running. If it expires on rollback too, the Prisma pool closes that connection before a later request can inherit the transaction.

A process that ends closes its pools ([server.ts](../../server.ts), [worker.ts](../../worker.ts), [gateway.ts](../../ssh-ws-proxy/gateway.ts)): idle connections at once, held ones as soon as they are returned, at most two seconds later.

## Dedicated clients outside the pools

- **Notification bus.** With a database URL and no `REDIS_URL`, each subscribing process opens one client for `LISTEN vch_notifications`. The web socket server and the proxy subscribe, including the proxy's sign-out handler. The worker publishes through Prisma. Redis or local mode costs zero PostgreSQL listeners. [Bus](../notification/bus.ts) · [Web subscription](../ws/notification-ws.ts) · [Proxy subscription](../../ssh-ws-proxy.ts)
- **Terminal handover.** The first terminal registration opens one client per proxy. It shares `LISTEN vch_terminal_handover` and session-level shared advisory locks across SSH, detached shells and RDP. Registration briefly takes a server lifecycle lock from `A`. Draining sends a notification on a separate Prisma connection while the caller holds its transaction, so allow two simultaneous Prisma slots for this path. [Registry](../server/terminal-handover.ts) · [Lifecycle lock](../ssh/lifecycle-lock.ts) · [RDP registration](../rdp/tickets.ts)

A new dedicated client belongs here and into `peakConnections()`. One that is opened per request or per job does not belong anywhere: it needs a pool, or nothing bounds it.

## Deployment arithmetic

The table assumes a PostgreSQL notification bus, an active terminal registry and production workers running separately from web. The proxy uses Prisma and server lifecycle locks. Its SSH and RDP paths change no stored files.

| Process | P | A | M | Bus | Terminal | Default peak |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Web | 10 | 10 | 10 | 1 | 0 | 31 |
| Worker | 10 | 10 | 10 | 0 | 0 | 30 |
| ssh-ws-proxy | 5 | 5 | 0 | 1 | 1 | 12 |
| One of each | 25 | 25 | 20 | 2 | 1 | **73** |

For identical settings, let `W`, `K` and `X` count web, worker and proxy processes and `B` be 1 for PostgreSQL notifications and 0 otherwise. Include overlapping replicas during rollout. `peakConnections()` knows one of each: add the others by hand.

```text
app peak = W × (P + A + M + B) + K × (P + A + M) + X × (P' + A' + B + 1)
         = 31W + 30K + 12X     (default settings, PostgreSQL bus)
```

Sum rows individually for mixed settings. Count in-process worker jobs against the hosting process's pools. If the proxy ever changes stored files, add `M` for it.

## Tuning invariants

1. Keep `app peak + other clients + headroom <= max_connections - superuser_reserved_connections - reserved_connections` for ordinary roles. Include migrations, backups, monitoring, operator sessions, other applications and temporary reconnect overlap. A lower limit of the role or the database counts instead.
2. PostgreSQL 16 defaults give `100 - 3 - 0 = 97` ordinary slots, which leaves 24 for everything else.
3. For example, `DB_POOL_SIZE=8` for every process gives `3 × 8 + 3 × 8 + 2 × 8 + 3 = 67`. Recalculate before increasing replicas, job concurrency or pool sizes. Shorter idle timeouts only reclaim idle sessions.
4. Keep both lock pools and both `LISTEN` clients on session-affine connections. A transaction-pooling proxy can change backends between statements.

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
