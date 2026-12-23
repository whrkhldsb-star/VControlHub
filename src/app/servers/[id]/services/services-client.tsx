"use client";

import { useMemo, useState } from "react";
import { SevereCommand } from "@/app/scheduled-tasks/severe-command";
import { ActionButton, ButtonLink } from "@/components/action-button";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { PageHeader, PageShell } from "@/components/page-shell";
import { InlineLoading, Notice, SegmentedTabs } from "@/components/ui-primitives";
import { formatDateTime } from "@/lib/datetime/format";
import { useApiResource } from "@/lib/hooks/use-api-resource";
import { api } from "@/lib/http/api-client";
import { useI18n } from "@/lib/i18n/use-locale";
import type { ManagedService, ServiceListDto } from "@/lib/server-services/types";
import { serverDetailsHref } from "@/lib/ui/deep-links";
import { UI_INPUT } from "@/lib/ui/classes";
import { ServiceLogDialog } from "./service-log-dialog";
import { ServiceRow } from "./service-row";
import { useServiceCommands } from "./use-service-commands";

type Filter = "attention" | "running" | "all";
/** A Windows server has some 300 services: the list grows on demand instead of rendering them all at once. */
const PAGE = 60;

const RUNNING = new Set(["running", "restarting", "starting", "stopping", "paused"]);

const matches = (filter: Filter) => (service: ManagedService) =>
	filter === "all" ? true : filter === "attention" ? service.attention !== null : RUNNING.has(service.state);

export function ServerServicesClient({ server, canFile, canFollow, canAskAi }: {
	server: { id: string; name: string; windows: boolean };
	canFile: boolean;
	canFollow: boolean;
	canAskAi: boolean;
}) {
	const { t, locale } = useI18n();
	const list = useApiResource<ServiceListDto>({
		key: server.id,
		fetcher: (signal) => api.get<ServiceListDto>(`/api/servers/${encodeURIComponent(server.id)}/services`, { signal }),
		keepPreviousData: true,
	});
	const commands = useServiceCommands({ serverId: server.id, canFollow, onSettled: () => void list.reload() });
	const { severe, tracked } = commands;
	const [chosen, setChosen] = useState<Filter | null>(null);
	const [query, setQuery] = useState("");
	const [limit, setLimit] = useState(PAGE);
	const [logOf, setLogOf] = useState<string | null>(null);

	const services = useMemo(() => list.data?.services ?? [], [list.data]);
	const counts = useMemo(() => ({
		attention: services.filter(matches("attention")).length,
		running: services.filter(matches("running")).length,
		all: services.length,
	}), [services]);
	// Opened with nothing to look at first, the page shows what runs. Decided once: repairing the last one changes no list.
	const [opened, setOpened] = useState<Filter | null>(null);
	if (opened === null && list.data) setOpened(counts.attention > 0 ? "attention" : "running");
	const filter: Filter = chosen ?? opened ?? "running";
	const needle = query.trim().toLowerCase();
	// What was changed on this visit stays in sight with its outcome, whatever list it belongs to now.
	const shown = useMemo(() => services.filter((service) => matches(filter)(service) || tracked[service.name] !== undefined).filter((service) =>
		!needle || service.name.toLowerCase().includes(needle) || service.description.toLowerCase().includes(needle)), [services, filter, needle, tracked]);

	const empty = needle ? t("serverServices.empty.search", { query: query.trim() })
		: services.length === 0 ? t("serverServices.empty.none") : t(`serverServices.empty.${filter === "all" ? "none" : filter}`);
	const system = list.data?.system ?? (server.windows ? "windows" : "systemd");

	return (
		<PageShell>
			<PageHeader
				eyebrow={t("serverServices.title")}
				title={t("serverServices.titleOf", { name: server.name })}
				description={t("serverServices.description")}
			>
				<ButtonLink variant="ghost" href={serverDetailsHref(server.id)}>{t("serverServices.back")}</ButtonLink>
				<ActionButton variant="secondary" onClick={() => void list.reload()} loading={list.loading && Boolean(list.data)} disabled={list.loading}>
					{t("serverServices.refresh")}
				</ActionButton>
			</PageHeader>
			{!canFile ? <Notice tone="info" compact className="mb-3">{t("serverServices.readOnly")}</Notice> : null}
			{list.error ? (
				<Notice tone="warning" title={t("serverServices.error.title")} className="mb-3" action={{ label: t("serverServices.retry"), onClick: () => void list.reload() }}>
					<p>{list.error}</p>
					<ButtonLink size="sm" variant="ghost" className="mt-2" href={serverDetailsHref(server.id)}>{t("serverServices.error.details")}</ButtonLink>
				</Notice>
			) : null}
			{list.loading && !list.data ? <InlineLoading label={t("serverServices.loading")} /> : null}
			{list.data ? (
				<>
					<div className="mb-3 flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
						<SegmentedTabs
							ariaLabel={t("serverServices.filter.label")}
							value={filter}
							onChange={(id) => { setChosen(id as Filter); setLimit(PAGE); }}
							items={(["attention", "running", "all"] as const).map((id) => ({ id, label: t(`serverServices.filter.${id}`), badge: counts[id] }))}
						/>
						<input
							type="search"
							className={`${UI_INPUT} sm:max-w-xs`}
							aria-label={t("serverServices.search.label")}
							placeholder={t("serverServices.search.placeholder")}
							value={query}
							onChange={(event) => { setQuery(event.target.value); setLimit(PAGE); }}
						/>
					</div>
					<p className="mb-2 text-xs text-[var(--text-muted)]">
						{t("serverServices.readAt", { time: formatDateTime(list.data.readAt, locale), channel: t(`serverServices.channel.${list.data.transport}`) })}
						{shown.length > 0 ? ` · ${t("serverServices.shown", { shown: Math.min(limit, shown.length), total: shown.length })}` : null}
					</p>
					{shown.length === 0 ? (
						<p data-inset className="px-3 py-6 text-center text-sm text-[var(--text-muted)]">{empty}</p>
					) : (
						<ul data-card className="p-0" aria-label={t("serverServices.title")}>
							{shown.slice(0, limit).map((service) => (
								<ServiceRow
									key={service.name}
									service={service}
									serverId={server.id}
									serverName={server.name}
									entry={tracked[service.name]}
									canFile={canFile}
									canAskAi={canAskAi}
									onAction={(action) => (service.platformNeeds && (action === "stop" || action === "disable")
										? commands.ask(service.name, action) : void commands.run(service.name, action))}
									onLog={canFollow ? () => setLogOf(service.name) : undefined}
								/>
							))}
						</ul>
					)}
					{shown.length > limit ? (
						<div className="mt-3 flex justify-center">
							<ActionButton variant="secondary" onClick={() => setLimit((current) => current + PAGE)}>
								{t("serverServices.showMore", { count: Math.min(PAGE, shown.length - limit) })}
							</ActionButton>
						</div>
					) : null}
				</>
			) : null}
			<ServiceLogDialog serverId={server.id} name={logOf} system={system} onClose={() => setLogOf(null)} />
			<ConfirmDialog
				open={severe !== null}
				title={severe ? t(`serverServices.severe.title.${severe.action}`, { service: severe.name }) : ""}
				description={severe ? <SevereCommand lead={t(severe.platformNeeds ? "serverServices.severe.platformLead" : "serverServices.severe.lead", { server: server.name, service: severe.name })} riskReasons={severe.riskReasons} where={null} command={null} /> : undefined}
				cancelLabel={t("common.cancel")}
				confirmLabel={severe ? t(`serverServices.action.${severe.action}`) : ""}
				confirmVariant="danger-solid"
				onCancel={commands.leave}
				onConfirm={() => (severe ? commands.run(severe.name, severe.action, true) : undefined)}
				closeOnBackdrop={false}
			/>
		</PageShell>
	);
}
