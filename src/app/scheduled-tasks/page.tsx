import { canReadCommandBody } from "@/lib/command/visibility";
import { requirePagePermission } from "@/lib/auth/page-guard";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { canReadScheduledTaskBody, projectScheduledTask } from "@/lib/scheduled-task/visibility";
import { listRecentScheduledTaskRuns, listScheduledTasks } from "@/lib/scheduled-task/service";
import { listServerProfiles } from "@/lib/server/service";
import { listTemplates } from "@/lib/command-template/service";

import { ScheduledTaskListClient } from "./scheduled-task-list-client";
import { PageShell } from "@/components/page-shell";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { localizeBuiltinTemplate } from "@/lib/command-template/builtin-labels";
import { localizeStoredText } from "@/lib/i18n/stored-sentences";

export const dynamic = "force-dynamic";

export default async function ScheduledTasksPage() {
	const session = await requirePagePermission("command:read", { redirectTo: "/scheduled-tasks" });
	const locale = await getServerLocale();
	const tr = (key: string, vars?: Record<string, string | number>) => t(key, locale, vars);
	const canCreate = sessionHasPermission(session, "command:create");
	const canManage = sessionHasPermission(session, "command:execute");
	const canApprove = sessionHasPermission(session, "command:approve");
	const canReadServers = sessionHasPermission(session, "server:read");
	const canReadPlaybooks = sessionHasPermission(session, "playbook:read");

	const [rows, servers, templates] = await Promise.all([
		listScheduledTasks(201, session),
		canCreate && canReadServers ? listServerProfiles(session) : Promise.resolve([]),
		listTemplates(200, session).then((rows) => rows.map((row) => localizeBuiltinTemplate(row, (key) => t(key, locale)))),
	]);

	const tasks = rows.slice(0, 200);
	const mayRead = (owner: string | null) => canReadCommandBody(session.userId, owner, canApprove);
	// Runs are listed only for a reader who may see what the task runs: their requests carry its output.
	const recentRuns = await listRecentScheduledTaskRuns(
		tasks.filter(task => canReadScheduledTaskBody(task, session)).map(task => task.id),
		session,
	);
	const serialized = tasks.map(task => projectScheduledTask(task, session)).map((t) => ({
		id: t.id,
		name: t.name,
		cronExpression: t.cronExpression,
		scheduleType: t.scheduleType,
		runAt: t.runAt?.toISOString() ?? null,
		command: t.command,
		reason: t.reason,
		plan: t.plan,
		verificationCommand: t.verificationCommand,
		rollbackCommand: t.rollbackCommand,
		approvalRequired: t.approvalRequired,
		source: t.source,
		templateId: t.templateId,
		status: t.status,
		serverIds: canReadServers ? t.serverIds : [],
		lastRunAt: t.lastRunAt?.toISOString() ?? null,
		nextRunAt: t.nextRunAt?.toISOString() ?? null,
		lastResult: localizeStoredText(t.lastResult, locale),
		runCount: t.runCount,
		recentRuns: (recentRuns[t.id] ?? []).map((run) => ({
			id: run.id,
			commandRequestId: run.commandRequestId,
			status: run.status,
			manual: run.manual,
			dispatchedAt: run.dispatchedAt.toISOString(),
			completedAt: run.completedAt?.toISOString() ?? null,
		})),
		createdAt: t.createdAt.toISOString(),
		creator: t.creator ? { username: t.creator.username, displayName: t.creator.displayName } : null,
	}));

	const serverOptions = servers.map((s) => ({ id: s.id, name: s.name, enabled: s.enabled, operatingSystem: s.operatingSystem }));
	const templateOptions = templates.filter(template => template.isBuiltin || mayRead(template.createdById)).map((template) => ({
		id: template.id,
		name: template.name,
		description: template.description,
		command: template.command,
		rollbackCommand: template.rollbackCommand,
		variables: template.variables,
		tags: template.tags,
	}));

	return (
		<PageShell>
			<ScheduledTaskListClient
				initialHasMore={rows.length > tasks.length}
				header={{ eyebrow: t("scheduledTasksPage.eyebrow", locale), title: tr("scheduledTasksPage.header.title"), description: tr("scheduledTasksPage.header.description") }}
				tasks={serialized} servers={serverOptions} templates={templateOptions} canCreate={canCreate} canManage={canManage} canApprove={canApprove} canReadServers={canReadServers} canReadPlaybooks={canReadPlaybooks} />
		</PageShell>
	);
}
