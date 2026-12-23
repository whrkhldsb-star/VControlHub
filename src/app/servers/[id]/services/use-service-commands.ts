"use client";

import { useCallback, useMemo, useState } from "react";
import { severeRefusal } from "@/app/scheduled-tasks/severe-command";
import { api } from "@/lib/http/api-client";
import { getErrorMessage } from "@/lib/http/error-message";
import { useResourcePolling } from "@/lib/http/use-resource-polling";
import { useI18n } from "@/lib/i18n/use-locale";
import type { ServiceAction, ServiceActionFiled } from "@/lib/server-services/types";

/** Where a service's last command stands, as its row says it. */
export type ServiceCommandPhase = "filing" | "running" | "waiting" | "done" | "failed" | "rejected" | "cancelled" | "unknown" | "unfollowed";

export type TrackedServiceCommand = {
	action: ServiceAction;
	phase: ServiceCommandPhase;
	commandId?: string;
	/** The first line of why it failed. */
	reason?: string;
};

/** A change that would run at once and can cut the server off: asked about before it is filed. */
export type SevereServiceAction = { name: string; action: ServiceAction; riskReasons: string[] };

type CommandTarget = { status?: string; outcomeUnknown?: boolean; stderr?: string | null; stdout?: string | null };
type CommandDetail = { id: string; status: string; haltReason?: string | null; targets?: CommandTarget[] };

const OPEN: ReadonlySet<ServiceCommandPhase> = new Set(["running", "waiting"]);

const firstLine = (text: string | null | undefined) => (text ?? "").split(/\r?\n/).map((line) => line.trim()).find(Boolean)?.slice(0, 240);

/** The phase a request's status means for the row; the reason of a failure is its target's first error line. */
export function phaseOf(command: CommandDetail): Pick<TrackedServiceCommand, "phase" | "reason"> {
	const target = command.targets?.[0];
	switch (command.status) {
		case "PENDING_APPROVAL":
			return { phase: "waiting" };
		case "COMPLETED":
			return { phase: "done" };
		case "REJECTED":
			return { phase: "rejected" };
		case "CANCELLED":
			return { phase: "cancelled" };
		case "FAILED":
			if (target?.outcomeUnknown || command.haltReason === "OUTCOME_UNKNOWN") return { phase: "unknown" };
			return { phase: "failed", reason: firstLine(target?.stderr) ?? firstLine(target?.stdout) };
		default:
			return { phase: "running" };
	}
}

/**
 * Files a service's action and follows its request until it ends: every two seconds while one is open and the tab is
 * in view, never longer than the request lives. `onSettled` reads the list again once one has ended.
 */
export function useServiceCommands({ serverId, canFollow, onSettled }: { serverId: string; canFollow: boolean; onSettled: () => void }) {
	const { t } = useI18n();
	const [tracked, setTracked] = useState<Record<string, TrackedServiceCommand>>({});
	const [severe, setSevere] = useState<SevereServiceAction | null>(null);
	const open = useMemo(() => Object.entries(tracked).filter(([, entry]) => entry.commandId && OPEN.has(entry.phase)), [tracked]);
	const openKey = open.map(([name, entry]) => `${name}=${entry.commandId}`).join("\n");

	const fetcher = useCallback(async (signal: AbortSignal) => Promise.all(openKey.split("\n").filter(Boolean).map(async (pair) => {
		const [name, id] = [pair.slice(0, pair.lastIndexOf("=")), pair.slice(pair.lastIndexOf("=") + 1)];
		const { command } = await api.get<{ command: CommandDetail }>(`/api/commands/${encodeURIComponent(id)}`, { signal });
		return { name, command };
	})), [openKey]);

	useResourcePolling({
		fetcher, intervalSeconds: 2, enabled: canFollow && open.length > 0, maxBackoffSeconds: 15,
		onSuccess: (answers) => {
			setTracked((current) => {
				const next = { ...current };
				for (const { name, command } of answers) {
					const entry = next[name];
					if (entry && entry.commandId === command.id) next[name] = { ...entry, ...phaseOf(command) };
				}
				return next;
			});
			// Decided from the answers: React runs the updater above later than this line.
			if (answers.some(({ command }) => !OPEN.has(phaseOf(command).phase))) onSettled();
		},
	});

	const run = useCallback(async (name: string, action: ServiceAction, acknowledgeRisk = false) => {
		setTracked((current) => ({ ...current, [name]: { action, phase: "filing" } }));
		try {
			const filed = await api.post<ServiceActionFiled>(`/api/servers/${encodeURIComponent(serverId)}/services`, { action, name, ...(acknowledgeRisk ? { acknowledgeRisk } : {}) });
			const phase = filed.status === "PENDING_APPROVAL" ? "waiting" : canFollow ? "running" : "unfollowed";
			setTracked((current) => ({ ...current, [name]: { action, phase, commandId: filed.commandId } }));
		} catch (error) {
			const asked = acknowledgeRisk ? null : severeRefusal(error);
			if (asked) {
				setTracked(({ [name]: _notFiled, ...rest }) => rest);
				setSevere({ name, action, riskReasons: asked.riskReasons });
				return;
			}
			setTracked((current) => ({ ...current, [name]: { action, phase: "failed", reason: getErrorMessage(error, t("serverServices.progress.failedNoReason")) } }));
		}
		setSevere(null);
	}, [canFollow, serverId, t]);

	return { tracked, run, severe, leave: () => setSevere(null) };
}
