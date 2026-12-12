import type { Prisma } from "@prisma/client";

type PendingOffsiteKey = { id: string; createdAt: Date };
type UploadResult =
  | { ok: true; skipped: boolean }
  | { ok: false; error: string; code?: string };

/** An expired receipt keeps its size. It must never become a fresh upload. */
export function offsiteSkipReason(record: { status: string; offsiteKey: string | null; offsiteSize: string | null }) {
  if (record.status !== "COMPLETED") return "backup_not_completed";
  if (record.offsiteKey) return "already_uploaded";
  if (record.offsiteSize != null) return "offsite_expired";
}

function pendingPage(after: PendingOffsiteKey | null, take: number) {
  // A successful upload leaves the result set. A cursor with skip: 1 would
  // skip a still-pending backup at every page boundary.
  const keyset = after ? {
    OR: [{ createdAt: { gt: after.createdAt } }, { createdAt: after.createdAt, id: { gt: after.id } }],
  } : {};
  return {
    where: { status: "COMPLETED", offsiteKey: null, offsiteSize: null, ...keyset },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take,
    select: { id: true, createdAt: true },
  } satisfies Prisma.BackupRecordFindManyArgs;
}

export async function catchUpOffsiteUploads(
  input: { limit?: number; signal?: AbortSignal },
  fetchPage: (page: ReturnType<typeof pendingPage>) => Promise<PendingOffsiteKey[]>,
  upload: (id: string) => Promise<UploadResult>,
) {
  const maxRecords = input.limit === undefined
    ? Number.POSITIVE_INFINITY
    : Math.max(1, Math.min(input.limit, 5000));
  let uploaded = 0;
  let failed = 0;
  let skipped = 0;
  let observed = 0;
  const errors: string[] = [];
  let after: PendingOffsiteKey | null = null;
  while (observed < maxRecords) {
    input.signal?.throwIfAborted();
    const take = Math.min(100, maxRecords - observed);
    const records = await fetchPage(pendingPage(after, take));
    for (const record of records) {
      input.signal?.throwIfAborted();
      const result = await upload(record.id);
      if (result.ok && !result.skipped) uploaded++;
      else if (result.ok) skipped++;
      else {
        failed++;
        const code = result.code === undefined ? "" : `${result.code}: `;
        if (errors.length < 5) errors.push(`${record.id}: ${code}${result.error}`);
      }
    }
    observed += records.length;
    if (records.length < take) break;
    after = records.at(-1)!;
  }
  return { observed, uploaded, failed, skipped, errors };
}
