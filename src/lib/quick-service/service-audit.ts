import type { QuickServiceTarget } from "./docker-cli";
import { withQuickServiceLease, type QuickServiceLease } from "./lease";
import { isQuickServiceTargetConsistent, quickServiceEndpointFingerprint } from "./target-identity";
import { SSH_ENDPOINT_IDENTITY_SELECT } from "@/lib/ssh/server-connection-select";
import { writeAuditLog } from "@/lib/auth/audit-log";
import { prisma } from "@/lib/db";
import { ForbiddenError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";

/* -- Audit writer ------------------------------------------------------- */

export type QuickServiceDiff = {
  before?: Record<string, unknown> | null;
  after?: Record<string, unknown> | null;
};

export type QuickServiceSnapshot = NonNullable<Awaited<ReturnType<typeof readQuickServiceSnapshot>>>;

/**
 * What an audit entry may keep of a service's configuration: the environment is stored with its generated
 * administrator passwords and tokens (MinIO, n8n, Pi-hole, code-server ...), and every start, stop, refresh and
 * uninstall copied the whole of it into audit_logs, which are viewed, exported, backed up and kept. Only the names
 * of the variables are kept.
 */
export function redactSnapshotForAudit(snapshot: Record<string, unknown> | null | undefined): Record<string, unknown> | null | undefined {
  if (!snapshot || typeof snapshot.envJson !== "string") return snapshot;
  let names: string[] = [];
  try {
    const parsed: unknown = JSON.parse(snapshot.envJson);
    if (parsed && typeof parsed === "object") names = Object.keys(parsed as Record<string, unknown>);
  } catch { /* unreadable: nothing to name */ }
  return { ...snapshot, envJson: JSON.stringify(Object.fromEntries(names.map((name) => [name, "***"]))) };
}

/** The service and its job keep a failure by code. The audit log keeps words, in the platform's language, and not all of a long output. */
function inWords<T extends Record<string, unknown> | null | undefined>(entry: T): T {
  return entry && typeof entry.error === "string" ? { ...entry, error: localizeStoredSentence(entry.error).slice(0, 500) } : entry;
}

export async function writeQuickServiceAudit(input: {
  /** Where the service runs: an entry about a customer's server belongs to that customer, one about the hub host to the platform. */
  target?: QuickServiceTarget;
  userId?: string | null;
  action: "install" | "start" | "stop" | "sync" | "update" | "uninstall";
  slug: string;
  status: "started" | "succeeded" | "failed";
  detail?: Record<string, string | number | boolean | null>;
  diff?: QuickServiceDiff | null;
  /** A queued operation's job attempt: its entries are written only while it still holds the job. */
  lease?: QuickServiceLease;
}) {
  try {
    type PrismaJsonValue = string | number | boolean | null | { [key: string]: PrismaJsonValue } | PrismaJsonValue[];
    const detail: Record<string, PrismaJsonValue> = {
      slug: input.slug,
      ...inWords(input.detail),
    };
    if (input.diff && (input.diff.before || input.diff.after)) {
      detail.diff = { before: inWords(redactSnapshotForAudit(input.diff.before)), after: inWords(redactSnapshotForAudit(input.diff.after)) } as unknown as PrismaJsonValue;
    }
    // The customer's own audit page lists entries by team; these used to carry none, so only the platform saw them.
    const teamId = input.target?.kind === "remote" ? input.target.expectedTeamId : undefined;
    const entry = {
      actorType: input.userId ? "USER" as const : "SYSTEM" as const,
      actorId: input.userId ?? undefined,
      severity: input.status === "failed" ? "WARNING" as const : "INFO" as const,
      detail,
      ...(teamId !== undefined ? { teamId } : {}),
    };
    if (input.lease) {
      // An attempt that lost its job writes nothing: another operation may own the service now.
      await withQuickServiceLease(input.lease, (db) => writeAuditLog({
        ...entry,
        action: `quick_service.${input.action}.${input.status}`,
      }, db));
    } else {
      await writeAuditLog({
        ...entry,
        action: `quick_service.${input.action}.${input.status}`,
      });
    }
  } catch {
    // Audit log failures must not flip an otherwise successful operation
    // into a perceived failure. The lifecycle module's primary return
    // value (the prisma row or thrown error) is the source of truth. A lost
    // lease is caught by the operation's next ownership check.
  }
}

/**
 * Snapshot the lifecycle-relevant columns of a quick service row so the
 * audit log can render a real "before/after" diff. Returns null for new
 * slugs that have never been installed.
 */
export async function readQuickServiceSnapshot(slug: string, instanceKey: string, target?: QuickServiceTarget) {
  const row = await prisma.quickService.findUnique({
    where: { instanceKey_slug: { instanceKey, slug } },
    select: {
      id: true, slug: true, instanceKey: true, serverId: true,
      server: target?.kind === "remote" ? { select: { teamId: true, ...SSH_ENDPOINT_IDENTITY_SELECT } } : false,
      status: true, port: true, containerId: true, image: true, path: true, internalPort: true,
      extraPortsJson: true, command: true, envJson: true, volumesJson: true, error: true,
    },
  });
  if (!row) return null;
  if (row.slug !== slug || row.instanceKey !== instanceKey || !isQuickServiceTargetConsistent(instanceKey, row.serverId)) {
    throw new ForbiddenError(t("backend.quickService.targetMismatch"));
  }
  const { server, ...snapshot } = row;
  if (target?.kind === "remote" && target.expectedTeamId !== undefined && (!server || target.expectedTeamId !== server.teamId ||
    (target.endpoint && quickServiceEndpointFingerprint(target.endpoint) !== quickServiceEndpointFingerprint(server)))) {
    throw new ForbiddenError(t("backend.command.connectionChanged"));
  }
  return snapshot;
}

export async function captureQuickServiceSnapshot(slug: string, instanceKey: string = "hub-host", target?: QuickServiceTarget) {
  try {
    return await readQuickServiceSnapshot(slug, instanceKey, target);
  } catch {
    // A missing audit diff does not prevent a lifecycle operation. Installs
    // need the actual rollback state and use the strict reader directly.
    return null;
  }
}
