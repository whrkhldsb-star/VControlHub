import { createHash, randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { loadJobOwnerSession } from "@/lib/auth/owner-session";
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { serverTeamWhere } from "@/lib/auth/team-scope";
import { decrypt, encrypt } from "@/lib/crypto/service";
import { prisma } from "@/lib/db";
import { NotFoundError } from "@/lib/errors";
import { serverUiT as browserT } from "@/lib/i18n/ui-catalogs.server";
import { currentCopyLocale } from "@/lib/i18n/api-copy";
import type { QuickServiceInstallNotice } from "./install-notice";
import { HUB_HOST_INSTANCE_KEY } from "@/lib/job/quick-service-target";
import { INSTALL_REVEAL_PREFIX as PREFIX } from "@/lib/settings/internal-keys";

/**
 * How long the initial sign-in details of an install stay retrievable. They
 * were ten minutes and a single view: an operator who opened the link while
 * the request failed, or who came back after lunch, had lost a generated
 * password for good. They now stay until the operator confirms having saved
 * them, or until this much time has passed.
 */
export const INSTALL_REVEAL_TTL_MS = 24 * 60 * 60_000;

type Binding = { userId: string; teamId: string | null; serverId: string | null; slug: string };
type StoredReveal = { containerId: string; notice: QuickServiceInstallNotice };
export type InstallRevealView = { notice: QuickServiceInstallNotice; expiresAt: Date };

const keyFor = (ref: string, b: Binding) => PREFIX + createHash("sha256").update(JSON.stringify([ref, b.userId, b.teamId, b.serverId, b.slug])).digest("hex");
const liveSince = () => new Date(Date.now() - INSTALL_REVEAL_TTL_MS);
const unavailable = () => new NotFoundError(browserT("qsPage.reveal.unavailable", currentCopyLocale()));

export async function issueInstallReveal(binding: Binding, containerId: string, notice: QuickServiceInstallNotice) {
  const ref = randomUUID();
  await prisma.setting.create({ data: { key: keyFor(ref, binding), value: encrypt(JSON.stringify({ containerId, notice })) } });
  return ref;
}

export function pruneInstallReveals() {
  return prisma.setting.deleteMany({ where: { key: { startsWith: PREFIX }, updatedAt: { lte: liveSince() } } });
}

/**
 * The checks every access to a reveal repeats: the caller is still the
 * operator it was issued to, still may manage the target, and the service is
 * still the container the details were generated for.
 */
async function loadReveal(tx: Prisma.TransactionClient, ref: string, binding: Binding, session: SessionPayload) {
  const live = await loadJobOwnerSession(session.userId, binding.teamId, tx);
  if (!live || live.userId !== binding.userId || !sessionHasPermission(live, "docker:manage") || !sessionHasPermission(session, "docker:manage")) throw unavailable();
  const serverId = binding.serverId;
  if (!serverId && !live.roles.includes("admin")) throw unavailable();
  const service = await tx.quickService.findFirst({ where: { slug: binding.slug, serverId, instanceKey: serverId ?? HUB_HOST_INSTANCE_KEY,
    ...(serverId && { server: { AND: [serverTeamWhere(live, "manage"), serverTeamWhere(session, "manage"), { teamId: binding.teamId }] } }),
  }, select: { containerId: true } });
  if (!service?.containerId) throw unavailable();
  const key = keyFor(ref, binding);
  const row = await tx.setting.findUnique({ where: { key }, select: { value: true, updatedAt: true } });
  if (!row || row.updatedAt.getTime() <= liveSince().getTime()) throw unavailable();
  const saved = JSON.parse(decrypt(row.value)) as StoredReveal;
  if (saved.containerId !== service.containerId) throw unavailable();
  return { key, saved, expiresAt: new Date(row.updatedAt.getTime() + INSTALL_REVEAL_TTL_MS) };
}

/**
 * Show the initial sign-in details. Reading does not use them up: a request
 * whose answer never reached the browser can simply be repeated.
 */
export function readInstallReveal(ref: string, binding: Binding, session: SessionPayload): Promise<InstallRevealView> {
  return prisma.$transaction(async tx => {
    const { saved, expiresAt } = await loadReveal(tx, ref, binding, session);
    return { notice: saved.notice, expiresAt };
  }, { isolationLevel: "RepeatableRead" });
}

/** The operator confirmed having saved the details: they are deleted and cannot be shown again. */
export function acknowledgeInstallReveal(ref: string, binding: Binding, session: SessionPayload): Promise<void> {
  return prisma.$transaction(async tx => {
    const { key } = await loadReveal(tx, ref, binding, session);
    const removed = await tx.setting.deleteMany({ where: { key, updatedAt: { gt: liveSince() } } });
    if (removed.count === 0) throw unavailable();
  }, { isolationLevel: "RepeatableRead" });
}

/** Read and delete in one step, for callers that want the details exactly once. */
export function consumeInstallReveal(ref: string, binding: Binding, session: SessionPayload): Promise<QuickServiceInstallNotice> {
  return prisma.$transaction(async tx => {
    const { key, saved } = await loadReveal(tx, ref, binding, session);
    // Two concurrent consumers: only the one whose delete removed the row gets the details.
    const removed = await tx.setting.deleteMany({ where: { key, updatedAt: { gt: liveSince() } } });
    if (removed.count === 0) throw unavailable();
    return saved.notice;
  }, { isolationLevel: "RepeatableRead" });
}
