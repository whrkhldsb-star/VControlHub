-- ITSM deliveries that releases before 2026-11-22 queued, or left waiting for a platform review. Before the per-ticket
-- outbox (2026-11-21) every ticket change was an "itsm.outbound" job carrying the ticket's snapshot, delivered to each
-- outbound connection of the ticket's customer with one receipt per connection. The first release with the outbox
-- adopted such a job the next time the ticket changed or the job ran: one outbox event per connection, in the jobs'
-- order. A failed receipt of an earlier release, not yet bound to an owner, went on the job's "reviewEventIds" list
-- until a platform administrator bound it to the ticket's customer. The hub now reads neither form: what such jobs
-- still hold is settled here, as the adoption and the review would have. Rerunning changes nothing.

-- The jobs concerned: one still queued (not adopted yet, or adopted and not yet run), or one with a review list.
CREATE TEMP TABLE "itsm_legacy_jobs" AS
SELECT j."id", j."createdAt", j."status", j."payload",
    j."payload" ? 'reviewEventIds' AS "reviewList",
    NOT (j."payload" ? 'reviewEventIds') AND NOT (j."payload" ? 'adopted') AS "preOutbox",
    (SELECT bool_and(COALESCE(jsonb_typeof(j."payload" -> f) = 'string' AND btrim(j."payload" ->> f) <> '', false))
        FROM unnest(ARRAY['ticketId', 'eventType', 'title', 'description', 'status', 'priority']) AS f) AS "valid",
    j."payload" ->> 'ticketId' AS "ticketId",
    CASE WHEN jsonb_typeof(j."payload" -> 'teamId') = 'string' THEN j."payload" ->> 'teamId' END AS "teamId",
    COALESCE(j."payload" ->> 'eventType' IN ('ticket.updated', 'ticket.status_changed'), false)
        AND COALESCE(j."payload" ->> 'commentBody', '') = '' AS "stateOnly",
    jsonb_build_object('ticketId', j."payload" -> 'ticketId', 'eventType', j."payload" -> 'eventType',
        'title', j."payload" -> 'title', 'description', j."payload" -> 'description',
        'status', j."payload" -> 'status', 'priority', j."payload" -> 'priority',
        'category', CASE WHEN jsonb_typeof(j."payload" -> 'category') = 'string' THEN j."payload" -> 'category' ELSE 'null'::jsonb END,
        'teamId', CASE WHEN jsonb_typeof(j."payload" -> 'teamId') = 'string' THEN j."payload" -> 'teamId' ELSE 'null'::jsonb END)
    || CASE WHEN jsonb_typeof(j."payload" -> 'commentBody') = 'string'
        THEN jsonb_build_object('commentBody', j."payload" -> 'commentBody') ELSE '{}'::jsonb END AS "snapshot"
FROM "jobs" AS j
WHERE j."type" = 'itsm.outbound' AND jsonb_typeof(j."payload") = 'object' AND NOT (j."payload" ? 'eventId')
    AND (j."payload" ? 'reviewEventIds' OR j."status" IN ('PENDING', 'RUNNING'));

-- One row per delivery: each receipt a review list names, and each outbound connection of the customer of a job not
-- adopted yet, with its receipt if it has one (a receipt already settled, or one of another ticket or customer, is
-- left as it is). A state-only change is superseded at a connection that confirmed a later state of the ticket.
CREATE TEMP TABLE "itsm_legacy_deliveries" AS
SELECT l."id" AS "jobId", e."id" AS "eventId", e."connectionId", false AS "superseded"
FROM "itsm_legacy_jobs" AS l
CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN jsonb_typeof(l."payload" -> 'reviewEventIds') = 'array'
    THEN l."payload" -> 'reviewEventIds' ELSE '[]'::jsonb END) AS r("id")
JOIN "itsm_events" AS e ON e."id" = r."id" AND e."externalId" = l."id" AND NOT e."ownerBound" AND e."status" NOT IN ('ok', 'ignored')
WHERE l."reviewList"
UNION ALL
SELECT l."id", e."id", c."id",
    l."stateOnly" AND EXISTS (
        SELECT 1 FROM "itsm_events" AS newer JOIN "jobs" AS nj ON nj."id" = newer."externalId"
        WHERE newer."direction" = 'outbound' AND newer."ownerBound" AND newer."status" = 'ok' AND newer."ticketId" = l."ticketId"
            AND newer."teamId" IS NOT DISTINCT FROM l."teamId" AND newer."connectionId" = c."id"
            AND newer."eventType" IN ('ticket.updated', 'ticket.status_changed') AND nj."type" = 'itsm.outbound'
            AND (nj."createdAt", nj."id") > (l."createdAt", l."id"))
FROM "itsm_legacy_jobs" AS l
JOIN "itsm_connections" AS c ON c."teamId" IS NOT DISTINCT FROM l."teamId" AND c."enabled"
    AND c."direction" IN ('outbound', 'bidirectional')
LEFT JOIN "itsm_events" AS e ON e."connectionId" = c."id" AND e."externalId" = l."id"
WHERE l."preOutbox" AND l."valid"
    AND (e."id" IS NULL OR (e."direction" = 'outbound' AND e."ticketId" = l."ticketId" AND e."status" NOT IN ('ok', 'ignored')
        AND (NOT e."ownerBound" OR e."teamId" IS NOT DISTINCT FROM l."teamId")));

-- A superseded receipt must never be sent: it would overwrite the later state the connection confirmed.
UPDATE "itsm_events" AS e
SET "status" = 'ignored', "errorMessage" = NULL,
    "payload" = jsonb_build_object('superseded', true, 'terminalAtMs', (extract(epoch FROM now()) * 1000)::bigint)
FROM "itsm_legacy_deliveries" AS d
WHERE d."superseded" AND e."id" = d."eventId";

-- An unbound receipt is bound to the ticket's customer under the review's checks: its ticket is the job's, that
-- ticket and the connection still belong to that customer. It keeps its status: one that failed or got no answer
-- is shown on the ITSM page as a delivery that needs attention, where the customer marks it received or sends it
-- again.
UPDATE "itsm_events" AS e
SET "ownerBound" = true, "teamId" = l."teamId", "payload" = e."payload" || jsonb_build_object('snapshot', l."snapshot")
FROM "itsm_legacy_deliveries" AS d JOIN "itsm_legacy_jobs" AS l ON l."id" = d."jobId"
WHERE e."id" = d."eventId" AND NOT d."superseded" AND NOT e."ownerBound" AND l."valid"
    AND e."connectionId" IS NOT NULL AND e."ticketId" = l."ticketId"
    AND EXISTS (SELECT 1 FROM "tickets" AS t WHERE t."id" = l."ticketId" AND t."teamId" IS NOT DISTINCT FROM l."teamId")
    AND EXISTS (SELECT 1 FROM "itsm_connections" AS c WHERE c."id" = e."connectionId"
        AND c."teamId" IS NOT DISTINCT FROM l."teamId" AND c."direction" IN ('outbound', 'bidirectional'));

-- A receipt the review could never bind (the ticket or the connection changed customer or is gone) is settled with
-- the reason, kept in the event log; it no longer holds back a later change of its ticket.
UPDATE "itsm_events" AS e
SET "status" = 'ignored',
    "errorMessage" = 'Not delivered: this receipt of an earlier release could not be bound to the ticket''s customer, because the ticket or the connection changed customer or was removed',
    "payload" = e."payload" || jsonb_build_object('terminalAtMs', (extract(epoch FROM now()) * 1000)::bigint)
FROM "itsm_legacy_deliveries" AS d
WHERE e."id" = d."eventId" AND NOT e."ownerBound" AND e."status" NOT IN ('ok', 'ignored');

-- A bound receipt of a job not adopted yet carries the snapshot it delivers, as an outbox event does.
UPDATE "itsm_events" AS e
SET "payload" = e."payload" || jsonb_build_object('snapshot', l."snapshot")
FROM "itsm_legacy_deliveries" AS d JOIN "itsm_legacy_jobs" AS l ON l."id" = d."jobId"
WHERE e."id" = d."eventId" AND NOT d."superseded" AND e."ownerBound" AND NOT (e."payload" ? 'snapshot');

-- A connection without a receipt gets its outbox event, waiting to be sent; the maintenance pass that schedules
-- outbox heads sends it in turn.
INSERT INTO "itsm_events" ("id", "connectionId", "teamId", "ownerBound", "direction", "eventType", "ticketId", "status", "externalId", "payload", "createdAt")
SELECT gen_random_uuid()::text, d."connectionId", l."teamId", true, 'outbound', l."payload" ->> 'eventType', l."ticketId", 'pending', l."id",
    jsonb_build_object('snapshot', l."snapshot"), (now() AT TIME ZONE 'UTC')
FROM "itsm_legacy_deliveries" AS d JOIN "itsm_legacy_jobs" AS l ON l."id" = d."jobId"
WHERE d."eventId" IS NULL AND NOT d."superseded";

-- Each ticket's stream at a connection keeps the jobs' order: an event waits for the one before it.
WITH stream AS (
    SELECT e."id",
        (round(extract(epoch FROM l."createdAt") * 1000))::bigint + row_number() OVER w AS "sequence",
        lag(e."id") OVER w AS "predecessor"
    FROM "itsm_events" AS e
    JOIN "itsm_legacy_jobs" AS l ON l."id" = e."externalId" AND l."preOutbox"
    WHERE e."ownerBound" AND e."direction" = 'outbound' AND e."status" NOT IN ('ok', 'ignored')
    WINDOW w AS (PARTITION BY e."connectionId", e."ticketId" ORDER BY l."createdAt", l."id")
)
UPDATE "itsm_events" AS e
SET "payload" = e."payload" || jsonb_build_object('sequence', s."sequence", 'predecessor', s."predecessor")
FROM stream AS s
WHERE e."id" = s."id";

-- The jobs end: their deliveries are outbox events now. A queued one is cancelled saying so (or, if its payload names
-- no ticket snapshot, saying that); a finished one keeps its outcome and loses its review list.
UPDATE "jobs" AS j
SET "payload" = (j."payload" - 'reviewEventIds') || jsonb_build_object('adopted', true),
    "status" = CASE WHEN j."status" IN ('PENDING', 'RUNNING') THEN 'CANCELLED'::"JobStatus" ELSE j."status" END,
    "errorMessage" = CASE WHEN j."status" NOT IN ('PENDING', 'RUNNING') THEN j."errorMessage"
        WHEN l."valid" THEN 'Ended at the upgrade: its deliveries are in the ticket''s outbox'
        ELSE 'Ended at the upgrade: its payload names no ticket snapshot, so nothing was delivered' END,
    "cancelledAt" = CASE WHEN j."status" IN ('PENDING', 'RUNNING') THEN (now() AT TIME ZONE 'UTC') ELSE j."cancelledAt" END,
    "completedAt" = CASE WHEN j."status" IN ('PENDING', 'RUNNING') THEN (now() AT TIME ZONE 'UTC') ELSE j."completedAt" END,
    "workerId" = CASE WHEN j."status" IN ('PENDING', 'RUNNING') THEN NULL ELSE j."workerId" END,
    "workerHeartbeatAt" = CASE WHEN j."status" IN ('PENDING', 'RUNNING') THEN NULL ELSE j."workerHeartbeatAt" END,
    "leaseExpiresAt" = CASE WHEN j."status" IN ('PENDING', 'RUNNING') THEN NULL ELSE j."leaseExpiresAt" END,
    "updatedAt" = CASE WHEN j."status" IN ('PENDING', 'RUNNING') THEN (now() AT TIME ZONE 'UTC') ELSE j."updatedAt" END
FROM "itsm_legacy_jobs" AS l
WHERE j."id" = l."id";

DROP TABLE "itsm_legacy_deliveries";

DROP TABLE "itsm_legacy_jobs";
