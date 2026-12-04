import { createHash, randomUUID } from "node:crypto";
import { loadJobOwnerSession } from "@/lib/api-token/authorization";
import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { serverTeamWhere } from "@/lib/auth/team-scope";
import { decrypt, encrypt } from "@/lib/crypto/service";
import { prisma } from "@/lib/db";
import { NotFoundError } from "@/lib/errors";
import { browserT } from "@/lib/i18n/browser-translations";
import { currentCopyLocale } from "@/lib/i18n/api-copy";
import type { QuickServiceInstallNotice } from "./install-notice";
import { HUB_HOST_INSTANCE_KEY } from "./target-identity";

const PREFIX = "quick-service.reveal.";
const TTL_MS = 10 * 60_000;
type Binding = { userId: string; teamId: string | null; serverId: string | null; slug: string };
const keyFor = (ref: string, b: Binding) => PREFIX + createHash("sha256").update(JSON.stringify([ref, b.userId, b.teamId, b.serverId, b.slug])).digest("hex");
export async function issueInstallReveal(binding: Binding, containerId: string, notice: QuickServiceInstallNotice) {
	const ref = randomUUID();
	await prisma.setting.create({ data: { key: keyFor(ref, binding), value: encrypt(JSON.stringify({ containerId, notice })) } });
	return ref;
}

export function pruneInstallReveals() {
	return prisma.setting.deleteMany({ where: { key: { startsWith: PREFIX }, updatedAt: { lte: new Date(Date.now() - TTL_MS) } } });
}

export function consumeInstallReveal(ref: string, binding: Binding, session: SessionPayload) {
	const unavailable = () => new NotFoundError(browserT("qsPage.reveal.unavailable", currentCopyLocale()));
	return prisma.$transaction(async tx => {
		const live = await loadJobOwnerSession(session.userId, binding.teamId, tx);
		if (!live || live.userId !== binding.userId || !sessionHasPermission(live, "docker:manage") || !sessionHasPermission(session, "docker:manage")) throw unavailable();
		const serverId = binding.serverId;
		if (!serverId && !live.roles.includes("admin")) throw unavailable();
		const service = await tx.quickService.findFirst({ where: { slug: binding.slug, serverId, instanceKey: serverId ?? HUB_HOST_INSTANCE_KEY,
			...(serverId && { server: { AND: [serverTeamWhere(live, "manage"), serverTeamWhere(session, "manage"), { teamId: binding.teamId }] } }),
		}, select: { containerId: true } });
		if (!service?.containerId) throw unavailable();
		// DELETE RETURNING prevents two tabs from revealing the same install.
		const [row] = await tx.$queryRaw<{ value: string }[]>`DELETE FROM settings WHERE key = ${keyFor(ref, binding)}
			AND "updatedAt" > CURRENT_TIMESTAMP - interval '10 minutes' RETURNING value`;
		if (!row) throw unavailable();
		const saved = JSON.parse(decrypt(row.value)) as { containerId: string; notice: QuickServiceInstallNotice };
		if (saved.containerId !== service.containerId) throw unavailable();
		return saved.notice;
	}, { isolationLevel: "RepeatableRead" });
}
