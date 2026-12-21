import { createHash } from "node:crypto";

import { executionRefusal } from "@/lib/auth/execution-actor";
import type { SessionPayload } from "@/lib/auth/session";
import { seesAllCustomers } from "@/lib/auth/team-scope";
import { ConflictError, ForbiddenError } from "@/lib/errors";
import { currentCopyLocale } from "@/lib/i18n/api-copy";
import { t } from "@/lib/i18n/service-translations";
import { shellQuote } from "@/lib/shell-quote";
import { buildSshParamsFromServer, execRemoteCommand, type SshConnectionParams } from "@/lib/ssh/client";
import { effectiveDeleteOrphans, isProtectedDeleteTarget, syncEndpointAccess } from "./bidirectional";
import { atSyncEndpoint, type SyncEndpoint } from "./endpoint-failure";
import { mirrorDeletionPlan, mirrorDirectoryIdentities, parseMirrorDirectory, readMirrorRoster } from "./mirror-directories";
import { assertSyncRemoteSucceeded } from "./remote-result";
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
	sourceSsh: SshConnectionParams;
	targetSsh: SshConnectionParams;
	sourcePath: string;
	targetPath: string;
	deleteOrphans: boolean;
	createMissingSource: boolean;
	confined: boolean;
}) {
	// Saving a job refuses this target too. The run checks again at the point of deletion because it acts on whatever
	// the stored job holds, saved before that check existed or brought in by an import: emptying a system directory is
	// not recoverable.
	if (input.deleteOrphans && isProtectedDeleteTarget(input.targetPath)) {
		throw new Error(`Refusing to delete everything in ${input.targetPath} that the source does not hold: it is a system directory.`);
	}
	const sourceSide = input.reverse ? "target" : "source";
	const targetSide = input.reverse ? "source" : "target";
	const probe = await atSyncEndpoint(sourceSide, execRemoteCommand({
		...input.sourceSsh,
		command: buildSyncSourceProbeCommand(input.sourcePath, input.deleteOrphans),
		timeout: 15000,
	}));
	assertSyncRemoteSucceeded(probe, "source check");
	let state = parseSyncSourceProbe(probe.stdout);
	if (!state) throw new Error(`source check returned no status for ${input.sourcePath}`);
	if (state === "missing" && input.createMissingSource && !input.deleteOrphans) {
		const created = await atSyncEndpoint(sourceSide, execRemoteCommand({
			...input.sourceSsh,
			command: input.confined ? preparePhysicalDirectory(input.sourcePath) : `mkdir -p -- ${shellQuote(input.sourcePath)}`,
			timeout: 15000,
		}));
		assertSyncRemoteSucceeded(created, "source mkdir");
		state = "empty";
	}
	if (state === "missing") {
		throw new Error(`Source directory ${input.sourcePath} does not exist; it is not created automatically. Check the path or mount, then retry.`);
	}
	if (state === "unreadable") {
		throw new Error(`Source directory ${input.sourcePath} is not readable by the sync user.`);
	}
	const targetProbe = (inspectOnly: boolean) => atSyncEndpoint(targetSide, execRemoteCommand({
		...input.targetSsh,
		command: buildSyncTargetPrepareCommand(input.targetPath, input.confined, input.deleteOrphans, inspectOnly),
		timeout: 15000,
	}));
	const prepared = await targetProbe(input.deleteOrphans);
	assertSyncRemoteSucceeded(prepared, "target check");
	if (!input.deleteOrphans) return;
	const missing = prepared.stdout.trim() === "VCH_SYNC_TARGET=missing";
	if (state === "empty" && input.deleteOrphans && prepared.stdout.includes("VCH_SYNC_TARGET=nonempty")) {
		throw new Error(`Source directory ${input.sourcePath} is empty; refusing to delete everything in ${input.targetPath}. Check that the source is mounted and populated.`);
	}
	const sourceIdentity = parseMirrorDirectory(input.sourcePath, probe.stdout).id;
	const identities = missing ? { sourceIdentity, targetIdentity: undefined }
		: mirrorDirectoryIdentities(input.sourcePath, probe.stdout, input.targetPath, prepared.stdout);
	const roster = async (ssh: SshConnectionParams, path: string, identity: string) => {
		const side = ssh === input.sourceSsh ? sourceSide : targetSide;
		const result = await atSyncEndpoint(side, execRemoteCommand({ ...ssh, command: buildMirrorRosterCommand(path, identity), timeout: 15_000 }));
		assertSyncRemoteSucceeded(result, "mirror inventory");
		return readMirrorRoster(result.stdout);
	};
	const [source, target] = await Promise.all([roster(input.sourceSsh, input.sourcePath, identities.sourceIdentity),
		identities.targetIdentity ? roster(input.targetSsh, input.targetPath, identities.targetIdentity) : undefined]);
	if (!source.entries.size && target?.entries.size) throw new ConflictError(t("filesPage.syncJobs.previewChanged", currentCopyLocale() ?? "en"));
	const plan = mirrorDeletionPlan([...(input.mirrorBinding ?? []), input.sourcePath, input.targetPath, probe.stdout,
		missing ? "absent" : prepared.stdout], source, missing ? undefined : target);
	if (!input.inspectOnly || input.mirrorConsent) checkMirrorConsent(plan, input.mirrorConsent);
	if (missing && !input.inspectOnly) {
		const created = await targetProbe(false);
		assertSyncRemoteSucceeded(created, "target mkdir");
		const pins = mirrorDirectoryIdentities(input.sourcePath, probe.stdout, input.targetPath, created.stdout);
		const newTarget = await roster(input.targetSsh, input.targetPath, pins.targetIdentity);
		if (newTarget.entries.size) throw new ConflictError(t("filesPage.syncJobs.previewChanged", currentCopyLocale() ?? "en"));
		return { ...pins, sourceRoster: source.digest, sourceManifest: source.manifest, targetRoster: newTarget.digest, displacedRoster: newTarget.displaced, plan };
	}
	return { ...identities, sourceRoster: source.digest, sourceManifest: source.manifest, targetRoster: target?.digest, displacedRoster: target?.displaced, plan };
}

async function resolveSyncDirectory(side: SyncEndpoint, server: SyncEndpointServer, directory: string, signal: AbortSignal) {
	const ssh = await buildSshParamsFromServer(server, server.sshKey, server.teamId);
	const response = await atSyncEndpoint(side, execRemoteCommand({ ...ssh, signal, command: `realpath -m -- ${shellQuote(directory)}`, timeout: 15000 }));
	assertSyncRemoteSucceeded(response, "resolve sync directory");
	const physical = response.stdout.replace(/\r?\n$/, "");
	if (!physical.startsWith("/") || /[\x00-\x1f\x7f]/.test(physical)) throw new Error("Invalid physical sync directory");
	return physical;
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
export async function authorizeLeg(current: RunJob, session: SessionPayload | null, reverse: boolean, signal: AbortSignal) {
	const refusal = await executionRefusal({ actor: session, createdBy: current.createdBy, teamId: current.teamId,
		permission: "storage:write", serverIds: [current.sourceServerId, current.targetServerId] });
	if (refusal) throw new ForbiddenError(refusal);
	assertDisjointSyncEndpoints(current);
	const deletes = effectiveDeleteOrphans(current.syncType, current.deleteOrphans);
	const access = syncEndpointAccess(current.syncType, current.deleteOrphans, reverse);
	const paths = await assertSyncEndpointsWithinReach([
		{ serverId: current.sourceServerId, server: current.sourceServer, path: current.sourcePath, ...access.source },
		{ serverId: current.targetServerId, server: current.targetServer, path: current.targetPath, ...access.target },
	], session);
	if (deletes && isProtectedDeleteTarget(current.targetPath)) throw new Error("Refusing mirror into a system directory");
	const [sourcePath, targetPath] = paths ? paths.map(path => path.remotePath) : deletes
		? await Promise.all([resolveSyncDirectory("source", current.sourceServer, current.sourcePath, signal), resolveSyncDirectory("target", current.targetServer, current.targetPath, signal)])
		: [current.sourcePath, current.targetPath];
	if (!sourcePath || !targetPath) throw new Error("Missing sync endpoint");
	const sameHost = current.sourceServer.host.toLowerCase() === current.targetServer.host.toLowerCase() && current.sourceServer.port === current.targetServer.port;
	assertDisjointSyncEndpoints({ ...current, sourcePath, targetPath, targetServerId: sameHost ? current.sourceServerId : current.targetServerId });
	if (deletes && isProtectedDeleteTarget(targetPath)) throw new Error(t("backend.sync.deleteTargetIsSystemDirectory"));
	return { sourcePath, targetPath, sourceConnection: paths?.[0]?.credentials, targetConnection: paths?.[1]?.credentials, confined: !!paths || deletes };
}

export async function previewMirrorRun(id: string, actor: SessionPayload, expectedUpdatedAt: Date, consent?: MirrorConsent) {
	const job = await getSyncJobForExecution(id);
	if (!job || job.updatedAt.getTime() !== expectedUpdatedAt.getTime() || !effectiveDeleteOrphans(job.syncType, job.deleteOrphans)) {
		throw new ConflictError(t("filesPage.syncJobs.previewChanged", currentCopyLocale() ?? "en"));
	}
	const signal = AbortSignal.timeout(45_000);
	const paths = await authorizeLeg(job, job.teamId && seesAllCustomers(actor) ? { ...actor, currentTeamId: job.teamId } : actor, false, signal);
	const result = await assertSyncSourceUsable({ ...paths, inspectOnly: true, mirrorBinding: mirrorBinding(job), mirrorConsent: consent, deleteOrphans: true, createMissingSource: false,
		sourceSsh: { ...(paths.sourceConnection ?? await buildSshParamsFromServer(job.sourceServer, job.sourceServer.sshKey, job.sourceServer.teamId)), signal },
		targetSsh: { ...(paths.targetConnection ?? await buildSshParamsFromServer(job.targetServer, job.targetServer.sshKey, job.targetServer.teamId)), signal } });
	return { ...result!.plan, targetPath: paths.targetPath };
}
