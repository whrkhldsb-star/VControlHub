import { localizeStoredSentence } from "@/lib/i18n/stored-sentences";
import { createHash } from "node:crypto";

import { executionRefusal } from "@/lib/auth/execution-actor";
import type { SessionPayload } from "@/lib/auth/session";
import { seesAllCustomers } from "@/lib/auth/team-scope";
import { BusinessError, ConflictError, ForbiddenError } from "@/lib/errors";
import { currentCopyLocale } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import { shellQuote } from "@/lib/shell-quote";
import { buildSshParamsFromServer, execRemoteCommand, type SshConnectionParams } from "@/lib/ssh/client";
import { effectiveDeleteOrphans, isBidirectionalSyncType, isProtectedDeleteTarget, syncEndpointAccess } from "./bidirectional";
import { atSyncEndpoint, remoteStep, SyncEndpointError, type SyncEndpointLabel } from "./endpoint-failure";
import { mirrorDeletionPlan, mirrorDirectoryIdentities, parseMirrorDirectory, readMirrorRoster, syncChangePlan } from "./mirror-directories";
import { remoteDetail } from "./remote-result";
import {
  buildMirrorRosterCommand,
  buildSyncSourceProbeCommand,
  buildSyncTargetPrepareCommand,
  parseSyncSourceProbe,
  preparePhysicalDirectory,
} from "./service-commands";
import { assertDisjointSyncEndpoints, assertSyncEndpointsWithinReach, getSyncJobForExecution } from "./service-crud";

type RunJob = NonNullable<Awaited<ReturnType<typeof getSyncJobForExecution>>>;
export type SyncEndpointServer = RunJob["sourceServer"];
export type MirrorConsent = { revision: string; highLoss: boolean };

/* ── endpoint preflight ───────────────────────────────────── */

/**
 * The source must already exist and be readable. It used to be created with
 * mkdir -p, so a mistyped path, a deleted directory or a mount that was not up
 * yet turned into an empty source — and a MIRROR (or delete-orphans) run then
 * deleted everything on the target. An existing but empty source is refused
 * the same way when deletion would empty a non-empty target: there is no
 * explicit "clear the target" operation, and an unmounted mount point looks
 * exactly like an empty directory.
 */
export async function assertSyncSourceUsable(input: {
  reverse?: boolean;
  mirrorBinding?: string[];
  mirrorConsent?: MirrorConsent;
  inspectOnly?: boolean;
  /** Inventory both trees for a preview of what the run would change, also for a job that never deletes. */
  preview?: boolean;
  sourceSsh: SshConnectionParams;
  targetSsh: SshConnectionParams;
  /** The servers this leg reads from and writes to, by name: a refusal says which one. */
  sourceName: string;
  targetName: string;
  sourcePath: string;
  targetPath: string;
  deleteOrphans: boolean;
  createMissingSource: boolean;
  confined: boolean;
}) {
  // The reverse leg of a two-way job reads from the job's target: a refusal names the job's own side.
  const sourceEnd: SyncEndpointLabel = { side: input.reverse ? "target" : "source", server: input.sourceName, directory: input.sourcePath };
  const targetEnd: SyncEndpointLabel = { side: input.reverse ? "source" : "target", server: input.targetName, directory: input.targetPath };
  // Saving a job refuses this target too. The run checks again at the point of deletion because it acts on whatever
  // the stored job holds, saved before that check existed or brought in by an import: emptying a system directory is
  // not recoverable.
  if (input.deleteOrphans && isProtectedDeleteTarget(input.targetPath)) throw new SyncEndpointError(targetEnd, "systemDirectory");
  const inventory = input.deleteOrphans || Boolean(input.preview && input.inspectOnly);
  const probe = await remoteStep(sourceEnd, execRemoteCommand({
    ...input.sourceSsh,
    command: buildSyncSourceProbeCommand(input.sourcePath, inventory),
    timeout: 15000,
  }));
  let state = parseSyncSourceProbe(probe.stdout);
  if (!state) throw new SyncEndpointError(sourceEnd, "checkFailed", { detail: remoteDetail(probe) || "no status" });
  if (state === "missing" && input.createMissingSource && !input.deleteOrphans) {
    await remoteStep(sourceEnd, execRemoteCommand({
      ...input.sourceSsh,
      command: input.confined ? preparePhysicalDirectory(input.sourcePath) : `mkdir -p -- ${shellQuote(input.sourcePath)}`,
      timeout: 15000,
    }), "mkdir");
    state = "empty";
  }
  if (state === "missing") throw new SyncEndpointError(sourceEnd, "directoryMissing");
  if (state === "unreadable") throw new SyncEndpointError(sourceEnd, "directoryUnreadable");
  const targetProbe = (inspectOnly: boolean) => remoteStep(targetEnd, execRemoteCommand({
    ...input.targetSsh,
    command: buildSyncTargetPrepareCommand(input.targetPath, input.confined, input.deleteOrphans, inspectOnly, inventory),
    timeout: 15000,
  }));
  const prepared = await targetProbe(inventory);
  if (!inventory) return;
  const missing = prepared.stdout.trim() === "VCH_SYNC_TARGET=missing";
  if (state === "empty" && input.deleteOrphans && prepared.stdout.includes("VCH_SYNC_TARGET=nonempty")) {
    throw new SyncEndpointError(sourceEnd, "sourceEmpty");
  }
  const sourceIdentity = parseMirrorDirectory(input.sourcePath, probe.stdout).id;
  const identities = missing ? { sourceIdentity, targetIdentity: undefined }
    : mirrorDirectoryIdentities(input.sourcePath, probe.stdout, input.targetPath, prepared.stdout);
  const roster = async (ssh: SshConnectionParams, path: string, identity: string) => {
    const result = await remoteStep(ssh === input.sourceSsh ? sourceEnd : targetEnd,
      execRemoteCommand({ ...ssh, command: buildMirrorRosterCommand(path, identity), timeout: 15_000 }));
    return readMirrorRoster(result.stdout);
  };
  const [source, target] = await Promise.all([roster(input.sourceSsh, input.sourcePath, identities.sourceIdentity),
    identities.targetIdentity ? roster(input.targetSsh, input.targetPath, identities.targetIdentity) : undefined]);
  if (state === "ready" && !source.entries.size && target?.entries.size) throw new ConflictError(t("filesPage.syncJobs.previewChanged", currentCopyLocale() ?? "en"));
  const plan = mirrorDeletionPlan([...(input.mirrorBinding ?? []), input.sourcePath, input.targetPath, probe.stdout,
    missing ? "absent" : prepared.stdout], source, missing ? undefined : target);
  if (input.deleteOrphans && (!input.inspectOnly || input.mirrorConsent)) checkMirrorConsent(plan, input.mirrorConsent);
  const changes = input.preview ? syncChangePlan(source, missing ? undefined : target, input.deleteOrphans) : undefined;
  if (missing && !input.inspectOnly) {
    const created = await targetProbe(false);
    const pins = mirrorDirectoryIdentities(input.sourcePath, probe.stdout, input.targetPath, created.stdout);
    const newTarget = await roster(input.targetSsh, input.targetPath, pins.targetIdentity);
    if (newTarget.entries.size) throw new ConflictError(t("filesPage.syncJobs.previewChanged", currentCopyLocale() ?? "en"));
    return { ...pins, sourceRoster: source.digest, sourceManifest: source.manifest, targetRoster: newTarget.digest, displacedRoster: newTarget.displaced, plan, changes };
  }
  return { ...identities, sourceRoster: source.digest, sourceManifest: source.manifest, targetRoster: target?.digest, displacedRoster: target?.displaced, plan, changes };
}

async function resolveSyncDirectory(endpoint: SyncEndpointLabel, server: SyncEndpointServer, signal: AbortSignal) {
  const ssh = await atSyncEndpoint(endpoint, buildSshParamsFromServer(server, server.sshKey, server.teamId));
  const response = await remoteStep(endpoint, execRemoteCommand({ ...ssh, signal, command: `realpath -m -- ${shellQuote(endpoint.directory)}`, timeout: 15000 }), "realpath");
  const physical = response.stdout.replace(/\r?\n$/, "");
  if (!physical.startsWith("/") || /[\x00-\x1f\x7f]/.test(physical)) {
    throw new SyncEndpointError(endpoint, "checkFailed", { detail: `realpath: ${physical.slice(0, 200)}` });
  }
  return physical;
}

/** The job's two ends as a person knows them. */
export function syncEndpointLabels(job: { sourceServer: { name: string }; targetServer: { name: string }; sourcePath: string; targetPath: string }) {
  return {
    source: { side: "source", server: job.sourceServer.name, directory: job.sourcePath } satisfies SyncEndpointLabel,
    target: { side: "target", server: job.targetServer.name, directory: job.targetPath } satisfies SyncEndpointLabel,
  };
}

/**
 * Fence cleanup to the same remote accounts, even when a Server record is repointed after a crash.
 * compat(remove by 2027-06-30): `legacy` is the form leases held before run receipts (2026-11-22), which the stale-run
 * cleanup still compares (runtime-recovery.ts).
 */
export function endpointIdentity(job: { sourceServer: SyncEndpointServer; targetServer: SyncEndpointServer }, legacy = false) {
  const endpoints = [job.sourceServer, job.targetServer].map(s => [
    s.id, s.teamId, s.host, s.port, s.username, s.hostKeySha256,
    ...(legacy ? [] : [s.managementMode, s.operatingSystem, s.managementMode === "AGENT" ? s.agentTokenHash : null]),
  ]);
  return createHash("sha256").update(JSON.stringify(endpoints)).digest("hex");
}

export const mirrorBinding = (job: RunJob) => [job.id, String(job.updatedAt?.getTime()), job.teamId ?? "", endpointIdentity(job)];

function checkMirrorConsent(plan: ReturnType<typeof mirrorDeletionPlan>, consent?: MirrorConsent) {
  if (consent && consent.revision !== plan.revision) throw new ConflictError(t("filesPage.syncJobs.previewChanged", currentCopyLocale() ?? "en"));
  if (plan.highLoss && !consent?.highLoss) throw new ConflictError(t("filesPage.syncJobs.lossStopped", currentCopyLocale() ?? "en", { count: plan.deletions, percent: plan.percent }));
}

/** Both preview and transfer use the same live actor, physical roots and per-operation grants. */
export async function authorizeLeg(current: RunJob, session: SessionPayload | null, reverse: boolean, signal: AbortSignal, inspect = false) {
  const refusal = await executionRefusal({ actor: session, createdBy: current.createdBy, teamId: current.teamId,
    permission: "storage:write", serverIds: [current.sourceServerId, current.targetServerId] });
  if (refusal) throw new ForbiddenError(localizeStoredSentence(refusal));
  assertDisjointSyncEndpoints(current);
  const deletes = effectiveDeleteOrphans(current.syncType, current.deleteOrphans);
  const access = syncEndpointAccess(current.syncType, current.deleteOrphans, reverse);
  const paths = await assertSyncEndpointsWithinReach([
    { serverId: current.sourceServerId, server: current.sourceServer, path: current.sourcePath, ...access.source },
    { serverId: current.targetServerId, server: current.targetServer, path: current.targetPath, ...access.target },
  ], session);
  const ends = syncEndpointLabels(current);
  if (deletes && isProtectedDeleteTarget(current.targetPath)) throw new SyncEndpointError(ends.target, "systemDirectory");
  // A preview resolves the physical directories as a deleting run does, so that it inventories where the run would write.
  const [sourcePath, targetPath] = paths ? paths.map(path => path.remotePath) : deletes || inspect
    ? await Promise.all([resolveSyncDirectory(ends.source, current.sourceServer, signal), resolveSyncDirectory(ends.target, current.targetServer, signal)])
    : [current.sourcePath, current.targetPath];
  if (!sourcePath || !targetPath) throw new Error("Missing sync endpoint");
  const sameHost = current.sourceServer.host.toLowerCase() === current.targetServer.host.toLowerCase() && current.sourceServer.port === current.targetServer.port;
  assertDisjointSyncEndpoints({ ...current, sourcePath, targetPath, targetServerId: sameHost ? current.sourceServerId : current.targetServerId });
  // A symbolic link may lead an ordinary directory to a system one: named as it resolved.
  if (deletes && isProtectedDeleteTarget(targetPath)) throw new SyncEndpointError({ ...ends.target, directory: targetPath }, "systemDirectory");
  return { sourcePath, targetPath, sourceConnection: paths?.[0]?.credentials, targetConnection: paths?.[1]?.credentials, confined: !!paths || deletes || inspect };
}

/**
 * Inspect both servers as the run would, writing nothing on either: the deletion plan a deleting run is confirmed
 * against, and with `preview` what any one-way run would copy and delete. Two-way jobs cannot be previewed: which
 * copy wins is decided file by file while they run.
 */
export async function previewSyncRun(id: string, actor: SessionPayload, expectedUpdatedAt: Date, options: { consent?: MirrorConsent; preview?: boolean } = {}) {
  const job = await getSyncJobForExecution(id);
  const deletes = job ? effectiveDeleteOrphans(job.syncType, job.deleteOrphans) : false;
  if (!job || job.updatedAt.getTime() !== expectedUpdatedAt.getTime() || (!deletes && !options.preview)) {
    throw new ConflictError(t("filesPage.syncJobs.previewChanged", currentCopyLocale() ?? "en"));
  }
  if (isBidirectionalSyncType(job.syncType)) throw new BusinessError(t("backend.sync.previewTwoWay"));
  // Another tab or the schedule is running it: the inspection would read a target that is being written.
  if (job.status === "RUNNING") throw new ConflictError(t("backend.sync.alreadyRunning"));
  const signal = AbortSignal.timeout(45_000);
  const paths = await authorizeLeg(job, job.teamId && seesAllCustomers(actor) ? { ...actor, currentTeamId: job.teamId } : actor, false, signal, options.preview);
  const result = await assertSyncSourceUsable({ ...paths, inspectOnly: true, preview: options.preview, mirrorBinding: mirrorBinding(job), mirrorConsent: options.consent,
    deleteOrphans: deletes, createMissingSource: false, sourceName: job.sourceServer.name, targetName: job.targetServer.name,
    sourceSsh: { ...(paths.sourceConnection ?? await buildSshParamsFromServer(job.sourceServer, job.sourceServer.sshKey, job.sourceServer.teamId)), signal },
    targetSsh: { ...(paths.targetConnection ?? await buildSshParamsFromServer(job.targetServer, job.targetServer.sshKey, job.targetServer.teamId)), signal } });
  return { ...result!.plan, targetPath: paths.targetPath, ...(result!.changes && { changes: result!.changes }) };
}
