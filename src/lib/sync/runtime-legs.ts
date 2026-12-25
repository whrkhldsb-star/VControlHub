import { sessionHasPermission } from "@/lib/auth/authorization";
import { loadExecutionActor } from "@/lib/auth/execution-actor";
import { PERMISSIONS } from "@/lib/auth/rbac";
import type { SessionPayload } from "@/lib/auth/session";
import { ForbiddenError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import {
  effectiveDeleteOrphans,
  isBidirectionalSyncType,
  rsyncFlagsForJob,
  type OneWaySyncStats,
} from "./bidirectional";
import { authorizeLeg, endpointIdentity, mirrorBinding, type MirrorConsent } from "./runtime-preflight";
import { runOneWayRsync } from "./runtime-transfer";
import { getSyncJobForExecution } from "./service-crud";
import { resolveSyncTargetAuth, SYNC_TARGET_AUTH_SETTING } from "./target-auth";

type Transfer = {
  mirrorConsent?: MirrorConsent;
  job: NonNullable<Awaited<ReturnType<typeof getSyncJobForExecution>>>; jobId: string; runId: string;
  manualActor?: SessionPayload;
  signal: AbortSignal;
  cancelSignal: AbortSignal;
  refresh: () => Promise<void>;
  onCleanupPending: () => void;
  onTransferStart?: () => void;
};

async function authorizeReturnLeg(input: Transfer, forwardPaths: Awaited<ReturnType<typeof authorizeLeg>>) {
  const { job, jobId, manualActor, signal } = input;
  const current = await getSyncJobForExecution(jobId);
  if (!current || current.teamId !== job.teamId || current.createdBy !== job.createdBy ||
    current.syncType !== job.syncType || current.sourcePath !== job.sourcePath || current.targetPath !== job.targetPath ||
    endpointIdentity(current) !== endpointIdentity(job)) {
    throw new ForbiddenError(t("backend.command.connectionChanged"));
  }
  const account = await loadExecutionActor(manualActor?.userId ?? job.createdBy, job.teamId);
  let live = account;
  if (account && manualActor) {
    // A limited token must not acquire all the live account's permissions on the return leg.
    const manual = manualActor;
    live = { ...account, permissions: PERMISSIONS.filter(p => sessionHasPermission(account, p) && sessionHasPermission(manual, p)),
      roles: account.roles.filter(role => manual.roles.includes(role)) };
  }
  const paths = await authorizeLeg(current, live, true, signal);
  if (paths.sourcePath !== forwardPaths.sourcePath || paths.targetPath !== forwardPaths.targetPath) {
    throw new ForbiddenError(t("backend.command.connectionChanged"));
  }
  return { current, paths };
}

export async function runSyncLegs(input: Transfer) {
  const { job, runId, manualActor, mirrorConsent, signal, cancelSignal, refresh, onCleanupPending, onTransferStart } = input;
  // Authorised when created is not authorised now: the runner (or the
  // creator, for a scheduled run) must still reach both enabled servers.
  const actor = manualActor ?? await loadExecutionActor(job.createdBy, job.teamId);
  const bidirectional = isBidirectionalSyncType(job.syncType);
  const deleteOrphans = effectiveDeleteOrphans(job.syncType, job.deleteOrphans);
  const forwardPaths = await authorizeLeg(job, actor, false, signal);
  const flags = rsyncFlagsForJob({
    syncType: job.syncType,
    deleteOrphans: job.deleteOrphans,
    compress: job.compress,
  });

  // Each leg's login follows the server it writes to; the platform default is
  // read once, and only when one of them follows it.
  let platformDefault: Promise<string> | null = null;
  const readPlatformDefault = () =>
    (platformDefault ??= import("@/lib/settings/service").then(({ getSetting }) => getSetting(SYNC_TARGET_AUTH_SETTING)));

  // Forward: source → target
  const forward = await runOneWayRsync({
    mirrorBinding: mirrorBinding(job), mirrorConsent,
    jobId: runId,
    checkOwnership: refresh,
    onCleanupPending,
    signal,
    cancelSignal,
    ...forwardPaths,
    leg: "fwd",
    auth: await resolveSyncTargetAuth(job.targetServer, readPlatformDefault),
    sourceServer: job.sourceServer,
    targetServer: job.targetServer,
    flags,
    deleteOrphans,
    allowTarFallback: !bidirectional,
    // Bidirectional legs never delete, and the reverse leg fills a newly
    // created side; one-way jobs must point at a real source.
    createMissingSource: bidirectional,
    onTransferStart,
  });

  let reverse: { stats: OneWaySyncStats } | null = null;
  let reverseError: string | null = null;
  if (bidirectional) {
    // Reverse: target → source (newer-wins via --update).
    // Bidirectional is not transactional — if reverse fails after forward,
    // record PARTIAL so operators see "forward done, reverse failed".
    try {
      const { current, paths } = await authorizeReturnLeg(input, forwardPaths);
      reverse = await runOneWayRsync({
        jobId: runId,
        checkOwnership: refresh,
        onCleanupPending,
        signal,
        cancelSignal,
        confined: paths.confined,
        sourceConnection: paths.targetConnection,
        targetConnection: paths.sourceConnection,
        leg: "rev",
        auth: await resolveSyncTargetAuth(current.sourceServer, readPlatformDefault),
        sourceServer: current.targetServer,
        targetServer: current.sourceServer,
        sourcePath: paths.targetPath,
        targetPath: paths.sourcePath,
        flags,
        deleteOrphans: false,
        allowTarFallback: false,
        createMissingSource: true,
      });
    } catch (revErr) {
      // Cancelled, not failed: the run is recorded as cancelled below.
      if (cancelSignal.aborted) throw revErr;
      reverseError = revErr instanceof Error ? revErr.message : String(revErr);
    }
  }
  return { forward, reverse, reverseError };
}
