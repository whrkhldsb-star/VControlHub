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

/** No free connection, a deadlock, a transaction cut short: answers about the moment that say nothing about the record. */
const PASSING = new Set(["P2024", "P2028", "P2034", "P2037"]);

type Gap = { count: number; from: Date; to: Date };

const waiting: AuditRecord[] = [];
let missing: Gap | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let retryMs = FIRST_RETRY_MS;

type Write = (record: AuditRecord) => Promise<void>;

export function keepAuditRecord(record: AuditRecord & { createdAt: Date }, write: Write) {
  if (waiting.length < MOST_WAITING) waiting.push(record);
  else countMissing(record.createdAt);
  retryLater(write);
}

function countMissing(from: Date, to = from, count = 1) {
  missing = {
    count: count + (missing?.count ?? 0),
    from: missing && missing.from < from ? missing.from : from,
    to: missing && missing.to > to ? missing.to : to,
  };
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
    let outcome = await attempt(record, write);
    // The account or the customer is gone since: the record keeps their ids in its text.
    if (outcome === "orphan") outcome = await attempt(withoutReferences(record), write);
    if (outcome === "later") return false;
    if (outcome !== "written") {
      logger.error("audit record refused for good", undefined, { action: record.action });
      countMissing(record.createdAt!);
    }
    waiting.shift();
  }
  if (!missing) return true;
  // What gets lost while this is written is a gap of its own.
  const { count, from, to } = missing;
  missing = null;
  const told = await attempt({ actorType: "SYSTEM", action: "audit.records_lost", severity: "CRITICAL", detail: { count, from: from.toISOString(), to: to.toISOString() } }, write);
  if (told === "written") return true;
  countMissing(from, to, count);
  return false;
}

/** `later`: the database takes nothing at the moment. `orphan`: a row the record points to is gone. `refused`: for good. */
async function attempt(record: AuditRecord, write: Write): Promise<"written" | "later" | "orphan" | "refused"> {
  try {
    await write(record);
    return "written";
  } catch (error) {
    const code = prismaErrorCode(error);
    if (code === "P2003") return "orphan";
    return isPrismaValidationError(error) || (code?.startsWith("P2") && !PASSING.has(code)) ? "refused" : "later";
  }
}

function withoutReferences({ actorId, teamId, ...record }: AuditRecord): AuditRecord {
  return { ...record, detail: { ...record.detail, ...(actorId ? { actorId } : {}), ...(teamId ? { teamId } : {}) } };
}
