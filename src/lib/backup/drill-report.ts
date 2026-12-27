import { isRecord } from "@/lib/type-guards";

const checkLabels = new Map([
  ["artifact", "backupsPage.drill.artifact"],
  ["sha256", "backupsPage.drill.digest"],
  ["gzip", "backupsPage.drill.compression"],
  ["database-format", "backupsPage.drill.dump"],
  ["full-database", "backupsPage.drill.dump"],
  ["archive-index", "backupsPage.drill.archive"],
  ["isolated-import", "backupsPage.drill.import"],
  ["release-migration", "backupsPage.drill.migrate"],
  ["business-data", "backupsPage.drill.business"],
  ["file-history", "backupsPage.drill.history"],
]);

function reportedChecks(payload: unknown): unknown[] | null {
  if (!isRecord(payload) || !isRecord(payload.drillReport)) return null;
  const { checks } = payload.drillReport;
  return Array.isArray(checks) ? checks : null;
}

/** Only display known checks. A newer worker may include details this client cannot interpret. */
export function readDrillChecks(payload: unknown) {
  const checks = reportedChecks(payload);
  if (!checks) return null;
  return checks.flatMap(check => {
    if (!isRecord(check) || typeof check.name !== "string") return [];
    const label = checkLabels.get(check.name);
    if (!label || (check.status !== "passed" && check.status !== "failed")) return [];
    return [{ name: check.name, label, passed: check.status === "passed" }];
  });
}

/** A completed legacy job may have no report. Only the worker's own import check proves a database restore. */
export function drillOutcome({ status, result }: { status: string; result: unknown }) {
  if (status === "PENDING" || status === "RUNNING") return "running";
  if (status !== "COMPLETED") return "failed";
  const checks = reportedChecks(result);
  if (!checks?.length) return "missing";
  if (checks.some(check => isRecord(check) && check.status === "failed")) return "failed";
  const known = readDrillChecks(result);
  if (!known?.length || known.length !== checks.length) return "missing";
  return known.some(check => check.name === "isolated-import") ? "isolated" : "checked";
}
