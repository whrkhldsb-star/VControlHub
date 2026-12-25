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
type Write = (record: AuditRecord) => Promise<void>;
type Backlog = {
  waiting: AuditRecord[];
  missing: Gap | null;
  /** A gap is taken out of missing while the database is being told about it. */
  reporting?: Gap;
  retryMs: number;
  timer?: ReturnType<typeof setTimeout>;
  /** How the records that wait are written, and the attempt to do it while it runs. */
  write?: Write;
  pass?: Promise<boolean>;
  /** Records on their way to the database for the first time. */
  writing: Set<Promise<void>>;
};

// One for the whole process: the pages' bundles and the server that hears of its end are built apart.
const shared = globalThis as typeof globalThis & { __vcontrolhubAuditBacklog?: Backlog };
const backlog = shared.__vcontrolhubAuditBacklog ??= { waiting: [], missing: null, retryMs: FIRST_RETRY_MS, writing: new Set() };

export function keepAuditRecord(record: AuditRecord & { createdAt: Date }, write: Write) {
  if (backlog.waiting.length < MOST_WAITING) backlog.waiting.push(record);
  else countMissing(record.createdAt);
  backlog.write = write;
  retryLater(write);
}

/** Lets the end of the process wait for a record on its way. */
export async function trackAuditWrite(write: Promise<void>): Promise<void> {
  backlog.writing.add(write);
  try {
    await write;
  } finally {
    backlog.writing.delete(write);
  }
}

/**
 * For a process that ends, before it closes its connections: records on their way are waited for, and those that wait are
 * tried once more. A database that does not answer holds up the end for `withinMs` at most.
 */
export async function settleAuditRecords(withinMs = 3_000): Promise<void> {
  const settled = (async () => {
    for (;;) {
      while (backlog.writing.size) await Promise.allSettled(backlog.writing);
      // A scheduled retry may have taken the last gap out of the queue while we waited.
      if (!backlog.write || (!backlog.pass && !backlog.waiting.length && !backlog.missing)) return;
      if (!await writeWaiting(backlog.write)) return;
    }
  })();
  let limit: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([settled, new Promise<void>((resolve) => { limit = setTimeout(resolve, withinMs); })]);
  clearTimeout(limit);
  const count = backlog.writing.size + backlog.waiting.length + (backlog.missing?.count ?? 0) + (backlog.reporting?.count ?? 0);
  if (count) logger.error("the process ends with audit records the database did not take", undefined, { count });
}

function countMissing(from: Date, to = from, count = 1) {
  const { missing } = backlog;
  backlog.missing = {
    count: count + (missing?.count ?? 0),
    from: missing && missing.from < from ? missing.from : from,
    to: missing && missing.to > to ? missing.to : to,
  };
}

function retryLater(write: Write) {
  if (backlog.timer) return;
  backlog.timer = setTimeout(() => {
    void writeWaiting(write).then((done) => {
      backlog.timer = undefined;
      backlog.retryMs = done ? FIRST_RETRY_MS : Math.min(backlog.retryMs * 2, LAST_RETRY_MS);
      if (!done || backlog.waiting.length || backlog.missing) retryLater(write);
    });
  }, backlog.retryMs);
  backlog.timer.unref();
}

/** False while the database takes nothing. One attempt at a time: two would write the first record twice. */
function writeWaiting(write: Write): Promise<boolean> {
  return backlog.pass ??= writeInOrder(write).finally(() => { backlog.pass = undefined; });
}

async function writeInOrder(write: Write): Promise<boolean> {
  const { waiting } = backlog;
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
  if (!backlog.missing) return true;
  // What gets lost while this is written is a gap of its own.
  const { count, from, to } = backlog.missing;
  backlog.reporting = backlog.missing;
  backlog.missing = null;
  const told = await attempt({ actorType: "SYSTEM", action: "audit.records_lost", severity: "CRITICAL", detail: { count, from: from.toISOString(), to: to.toISOString() } }, write);
  backlog.reporting = undefined;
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
