import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";
import { prisma } from "@/lib/db";
import { getSetting } from "@/lib/settings/service";
import { loadBoundAiOpsProvider } from "./provider-binding";
import { AI_OPS_DEFAULT_SCHEDULE_HOUR } from "./types";

async function loadInitialSettings() {
	const mode = await getSetting("ai.ops.mode");
	const providerId = await getSetting("ai.ops.provider");
	return {
		mode: mode === "autonomous" ? ("autonomous" as const) : ("recommendation" as const),
		providerId: providerId.trim() ? providerId : null,
		scanScheduleHour: AI_OPS_DEFAULT_SCHEDULE_HOUR,
	};
}

export async function getAiOpsPageSettings(session: SessionPayload) {
	const canManage = sessionHasPermission(session, "ai:ops:manage");
	const [settings, providerOptions] = await Promise.all([
		loadInitialSettings(),
		canManage
			? prisma.aiProvider.findMany({
					where: { createdBy: session.userId, enabled: true },
					select: { id: true, name: true, defaultModel: true },
					orderBy: [{ isDefault: "desc" }, { name: "asc" }],
					take: 100,
				})
			: [],
	]);

	// The saved provider by its name. It is not always one of this administrator's own (a colleague may have
	// chosen it), and a disabled or deleted one is skipped by the scan.
	const storedRow = settings.providerId
		? await prisma.aiProvider.findUnique({
				where: { id: settings.providerId },
				select: { name: true, defaultModel: true, enabled: true },
			})
		: null;
	const storedProvider = settings.providerId
		? {
				id: settings.providerId, name: storedRow?.name ?? null, defaultModel: storedRow?.defaultModel ?? null, available: storedRow?.enabled === true,
				approved: await loadBoundAiOpsProvider(settings.providerId) !== null,
			}
		: null;

	return { settings, providerOptions, storedProvider, canManage };
}
