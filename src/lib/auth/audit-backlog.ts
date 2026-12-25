/**
 * Audit records PostgreSQL did not take. What they tell has happened, so they are not dropped: they wait in the process
 * and are written once it answers again, with the time they are about. What cannot be written for good is counted, and
 * the audit log itself says that something is missing from it.
 */
import { isPrismaValidationError, prismaErrorCode } from "@/lib/errors/adapters";
import { createLogger } from "@/lib/logging";
import type { AuditRecord } from "./audit-log";

const logger = createLogger("audit");

/** Enough for minutes without a database; the first ones tell how it began, so later ones are only counted. */
const MOST_WAITING = 1_000;
const FIRST_RETRY_MS = 5_000;
const LAST_RETRY_MS = 60_000;

const waiting: AuditRecord[] = [];
let missing: { count: number; from: Date; to: Date } | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let retryMs = FIRST_RETRY_MS;

type Write = (record: AuditRecord) => Promise<void>;

export function keepAuditRecord(record: AuditRecord & { createdAt: Date }, write: Write) {
  if (waiting.length < MOST_WAITING) waiting.push(record);
  else countMissing(record.createdAt);
  retryLater(write);
}

function countMissing(at: Date) {
  missing = { count: (missing?.count ?? 0) + 1, from: missing?.from ?? at, to: at };
}

function retryLater(write: Write) {
  if (timer) return;
  timer = setTimeout(() => {
    void writeWaiting(write).then((done) => {
      timer = undefined;
      retryMs = done ? FIRST_RETRY_MS : Math.min(retryMs * 2, LAST_RETRY_MS);
      if (!done || waiting.length || missing) retryLater(write);
    });
  }, retryMs);
  timer.unref();
}

/** False while the database takes nothing. */
async function writeWaiting(write: Write): Promise<boolean> {
  while (waiting.length) {
    const record = waiting[0]!;
    // The account or the customer may be gone since: then the record keeps their ids in its text.
    const outcome = await attempt(record, write) ?? await attempt(withoutReferences(record), write);
    if (outcome === false) return false;
    if (outcome === null) {
      logger.error("audit record refused for good", undefined, { action: record.action });
      countMissing(record.createdAt!);
    }
    waiting.shift();
  }
  if (!missing) return true;
  const { count, from, to } = missing;
  const told = await attempt({ actorType: "SYSTEM", action: "audit.records_lost", severity: "CRITICAL", detail: { count, from: from.toISOString(), to: to.toISOString() } }, write);
  if (told) missing = null;
  return told === true;
}

/** True when written, false when the database takes nothing at the moment, null when it refuses this record. */
async function attempt(record: AuditRecord, write: Write): Promise<boolean | null> {
  try {
    await write(record);
    return true;
  } catch (error) {
    // P2024 and P2037: no connection was free, which says nothing about the record.
    const code = prismaErrorCode(error);
    const refused = isPrismaValidationError(error) || (code?.startsWith("P2") && code !== "P2024" && code !== "P2037");
    return refused ? null : false;
  }
}

function withoutReferences({ actorId, teamId, ...record }: AuditRecord): AuditRecord {
  return { ...record, detail: { ...record.detail, ...(actorId ? { actorId } : {}), ...(teamId ? { teamId } : {}) } };
}
