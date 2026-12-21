-- A command's journal stores each system line as a message code with its parameters, which the requests page says in
-- the reader's language. Releases before 2026-12-20 stored the English sentence instead, and the hub recognised those
-- sentences by pattern when it read them (only a whole single-line entry, never command output). Each line it
-- recognised gets the code and parameters it was shown with: the same patterns in the same order, the first match
-- wins, digits and word characters spelled out as the hub's patterns read them, and a line holding a line break is
-- left as it is because no pattern ever matched one. The hub then reads codes alone. Rerunning changes nothing: a
-- converted line starts with the code envelope, which no pattern matches.
WITH "patterns" ("rank", "pattern", "code", "names") AS (VALUES
    (1, '^Approved endpoint (.+@.+:[0-9]+)$', 'requestsPage.log.endpoint', ARRAY['endpoint']),
    (2, '^Command completed on (.+ \(.+:[0-9]+\)) with exit code ([0-9]+)\.$', 'requestsPage.log.completed', ARRAY['target', 'exitCode']),
    (3, '^Command failed on (.+ \(.+:[0-9]+\)) with exit code (-?[0-9]+)\.$', 'requestsPage.log.failed', ARRAY['target', 'exitCode']),
    (4, '^Command on (.+) was cancelled by the operator\.$', 'requestsPage.log.cancelled', ARRAY['target']),
    (5, '^Command on (.+) was stopped by the platform: its cancellation state could not be read from the database\. The remote process may still be running\.$', 'requestsPage.log.stopped', ARRAY['target']),
    (6, '^Agent execution on (.+)\.$', 'requestsPage.log.agent', ARRAY['target']),
    (7, '^Agent unavailable on (.+); falling back to direct SSH\.$', 'requestsPage.log.fallback', ARRAY['target']),
    (8, '^Agent unavailable on (.+); Windows nodes have no SSH fallback channel\.$', 'requestsPage.log.windows', ARRAY['target']),
    (9, '^Command executor threw on (.+ \(.+:[0-9]+\)): (.+)$', 'requestsPage.log.targetError', ARRAY['target', 'error']),
    (10, '^Skipped SSH for (.+): target/request already terminal \(.+\)\.$', 'requestsPage.log.terminal', ARRAY['target']),
    (11, '^Background SSH execution stopped because the operator cancelled the command request\.$', 'requestsPage.log.stoppedByOperator', ARRAY[]::TEXT[]),
    (12, '^Background SSH execution completed ([0-9]+)/([0-9]+) targets\.$', 'requestsPage.log.all', ARRAY['completed', 'total']),
    (13, '^Background SSH execution only completed ([0-9]+)/([0-9]+) targets; please check failed node logs\.$', 'requestsPage.log.partial', ARRAY['completed', 'total']),
    (14, '^Background SSH execution failed; ([0-9]+) targets all incomplete\.$', 'requestsPage.log.none', ARRAY['total']),
    (15, '^Background SSH execution found no executable targets\.$', 'requestsPage.log.empty', ARRAY[]::TEXT[]),
    (16, '^Command background executor failed: (.+)$', 'requestsPage.log.executorError', ARRAY['error']),
    (17, '^Background rollout halted \(([A-Za-z0-9_]+)\): completed ([0-9]+)/([0-9]+) targets, skipped ([0-9]+) queued target\(s\)\.$', 'requestsPage.log.halted', ARRAY['reason', 'completed', 'total', 'skipped']),
    (18, '^Rollout halted \(([A-Za-z0-9_]+)\); skipped ([0-9]+) unreserved queued target\(s\)\.$', 'requestsPage.log.skipped', ARRAY['reason', 'skipped']),
    (19, '^Command cancellation requested by .+; signalled ([0-9]+) local transports; awaiting executor acknowledgement for running targets\.$', 'requestsPage.log.cancelling', ARRAY['count']),
    (20, '^Approved but not-yet-running command detected: maintenance worker .+ has re-claimed it and placed it in the background SSH execution queue\.$', 'requestsPage.log.requeued', ARRAY[]::TEXT[]),
    (21, '^Stale executor .+ fenced at epoch [0-9]+; resuming ([0-9]+) queued target\(s\)\.$', 'requestsPage.log.resuming', ARRAY['count']),
    (22, '^Stale RUNNING command recovered at epoch [0-9]+ \(previous executor .+\): settled as ([A-Za-z0-9_]+) \(([A-Za-z0-9_]+)\)\.$', 'requestsPage.log.recoveredHalt', ARRAY['status', 'reason']),
    (23, '^Stale RUNNING command recovered at epoch [0-9]+ \(previous executor .+\): settled as ([A-Za-z0-9_]+)\.$', 'requestsPage.log.recovered', ARRAY['status']),
    (24, '^Stale RUNNING command detected: background executor .+; automatically archived as ([A-Za-z0-9_]+) based on target status\.$', 'requestsPage.log.archived', ARRAY['status']),
    (25, '^Stale RUNNING command detected: background executor .+, likely lost during service restart; automatically recovered to FAILED to avoid the task center being stuck long-term\.$', 'requestsPage.log.lost', ARRAY[]::TEXT[])
), "matched" AS (
    SELECT DISTINCT ON (l."id") l."id", p."code", p."names", regexp_match(l."summary", p."pattern") AS "values"
    FROM "execution_logs" l
    JOIN "patterns" p ON l."summary" ~ p."pattern"
    WHERE l."summary" !~ '[\n\r\u2028\u2029]'
    ORDER BY l."id", p."rank"
)
UPDATE "execution_logs" l
SET "summary" = 'vch:msg:1:' || jsonb_build_object(
        'code', m."code",
        'params', CASE WHEN cardinality(m."names") = 0 THEN '{}'::jsonb ELSE jsonb_object(m."names", m."values") END
    )::text
FROM "matched" m
WHERE l."id" = m."id";
