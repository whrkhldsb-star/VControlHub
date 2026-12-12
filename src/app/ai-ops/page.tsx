/**
 * /ai-ops — 智能 AI 运维 UI 页面。
 *
 * RSC reads the initial summary + recent logs + settings (mode / provider
 * / schedule hour) and hands them to a client component for filtering,
 * manual scan trigger, recommendation execute, and settings editor. The
 * scan trigger is synchronous and returns the latest log row, mirroring
 * the cost-summary page pattern.
 *
 * The read-permission check is
 * delegated to `requirePagePermission()` so the second-line guard is
 * uniform across routes — a forbidden request throws `ForbiddenError`
 * which the root `error.tsx` (or the local one) renders as
 * `<PermissionDenied />`. This avoids per-page "缺少权限" banners that
 * drift in copy and layout.
 */
import { sessionHasPermission } from "@/lib/auth/authorization";
import { requirePagePermission } from "@/lib/auth/page-guard";
import { assertAiOpsPlatformReader } from "@/lib/ai/ops/authorization";
import { listAiOpsLogs, summariseAiOps } from "@/lib/ai/ops/service";
import { getAiOpsPageSettings } from "@/lib/ai/ops/page-settings";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { PageShell } from "@/components/page-shell";

import { AiOpsPageClient } from "./ai-ops-page-client";

export const dynamic = "force-dynamic";

export default async function AiOpsPage() {
	const session = await requirePagePermission("ai:ops:read", { redirectTo: "/ai-ops" });
	// The API routes gate on platform-admin because AI-ops aggregates are
	// cross-tenant; the SSR page renders the same data, so it must gate too.
	// Without this a custom role granted `ai:ops:read` reads other teams'
	// fleet health straight off the server-rendered page.
	assertAiOpsPlatformReader(session);
	const canAutonomous = sessionHasPermission(session, "ai:ops:autonomous");
	const canChatAi = sessionHasPermission(session, "ai:chat");
	const canManageAi = sessionHasPermission(session, "ai:manage");
	const canManageAlerts = sessionHasPermission(session, "notification:manage");
	const canReadPlaybooks = sessionHasPermission(session, "playbook:read");
	const locale = await getServerLocale();

	const [summary, logs, { settings, providerOptions, storedProvider, canManage }] = await Promise.all([
		summariseAiOps(),
		listAiOpsLogs({ limit: 20 }),
		getAiOpsPageSettings(session),
	]);

	return (
		<PageShell>
			<AiOpsPageClient
				header={{ eyebrow: t("aiOpsPage.eyebrow", locale), title: t("aiOpsPage.title", locale), description: t("aiOpsPage.desc", locale) }}
				initialSummary={summary}
				initialLogs={logs}
				initialTotal={summary.total}
				initialHasMore={summary.total > 20}
				initialSettings={settings}
				providerOptions={providerOptions}
				storedProvider={storedProvider}
				canManage={canManage}
				canAutonomous={canAutonomous}
				canChatAi={canChatAi}
				canManageAi={canManageAi}
				canManageAlerts={canManageAlerts}
				canReadPlaybooks={canReadPlaybooks}
			/>
		</PageShell>
	);
}
