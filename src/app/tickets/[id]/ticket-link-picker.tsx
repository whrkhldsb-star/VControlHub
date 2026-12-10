"use client";

import { useEffect, useId, useState } from "react";

import { csrfFetch } from "@/lib/auth/csrf-client";
import { formatDateTime } from "@/lib/datetime/format";
import { getErrorMessage } from "@/lib/http/error-message";
import { getDomainStatusLabel } from "@/lib/i18n/domain-labels";
import { useI18n } from "@/lib/i18n/use-locale";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";

export type TicketLinkCandidate = {
	id: string;
	label: string;
	detail: string | null;
	createdAt?: string;
	titleHidden?: boolean;
};

/** The id a link action sends: the picked candidate's, or what was pasted into the box. */
export function linkTargetId(pick: Pick<TicketLinkCandidate, "id"> | null, typed: string) {
	return pick?.id ?? typed.trim();
}

/**
 * Search the servers or the recent command requests a ticket can be linked to (S4-8). The page used to ask
 * for their internal ids; the list comes from the ticket's own customer and the caller's read access, so
 * every entry can be linked. Pasting an id still works: whatever is typed is sent when nothing is picked.
 */
export function TicketLinkPicker({
	ticketId,
	kind,
	inputValue,
	onInputChange,
	onPick,
	ariaLabel,
	disabled,
}: {
	ticketId: string;
	kind: "server" | "command";
	inputValue: string;
	/** Typing or pasting: whatever was picked before no longer applies. */
	onInputChange: (value: string) => void;
	onPick: (candidate: TicketLinkCandidate) => void;
	ariaLabel: string;
	disabled?: boolean;
}) {
	const { t, locale } = useI18n();
	const listId = useId();
	const [open, setOpen] = useState(false);
	const [results, setResults] = useState<TicketLinkCandidate[] | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const query = inputValue.trim();

	useEffect(() => {
		if (!open) return;
		const controller = new AbortController();
		// A pause after typing before asking: one request per search, not per key.
		const timer = window.setTimeout(async () => {
			setLoading(true);
			try {
				const params = new URLSearchParams({ candidates: kind });
				if (query) params.set("q", query);
				const data = await csrfFetch<{ candidates?: TicketLinkCandidate[] }>(
					`/api/tickets/${encodeURIComponent(ticketId)}/timeline?${params}`,
					{ signal: controller.signal },
				);
				if (controller.signal.aborted) return;
				setResults(data.candidates ?? []);
				setError(null);
			} catch (cause) {
				if (!controller.signal.aborted) setError(getErrorMessage(cause, t("ticketsDetail.picker.loadFailed")));
			} finally {
				if (!controller.signal.aborted) setLoading(false);
			}
		}, 250);
		return () => {
			controller.abort();
			window.clearTimeout(timer);
		};
	}, [open, query, kind, ticketId, t]);

	const describe = (candidate: TicketLinkCandidate) => {
		if (kind === "server") return candidate.detail;
		const parts = [candidate.detail ? getDomainStatusLabel(t, candidate.detail) : null, candidate.createdAt ? formatDateTime(candidate.createdAt, locale) : null];
		return parts.filter(Boolean).join(" · ");
	};

	return (
		<div
			className="relative min-w-0 flex-1"
			onBlur={(event) => {
				if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setOpen(false);
			}}
		>
			<input
				role="combobox"
				aria-label={ariaLabel}
				aria-expanded={open}
				aria-controls={listId}
				aria-autocomplete="list"
				autoComplete="off"
				spellCheck={false}
				disabled={disabled}
				className={cn(UI_INPUT, "w-full")}
				value={inputValue}
				placeholder={t(kind === "server" ? "ticketsDetail.picker.serverPlaceholder" : "ticketsDetail.picker.commandPlaceholder")}
				onFocus={() => setOpen(true)}
				onChange={(event) => {
					onInputChange(event.currentTarget.value);
					setOpen(true);
				}}
				onKeyDown={(event) => {
					if (event.key === "Escape") setOpen(false);
				}}
			/>
			{open ? (
				<ul
					id={listId}
					role="listbox"
					aria-label={t(kind === "server" ? "ticketsDetail.picker.serverList" : "ticketsDetail.picker.commandList")}
					data-popover
					className="absolute left-0 right-0 z-20 mt-1 max-h-60 overflow-y-auto py-1"
				>
					{error ? (
						<li className="px-3 py-2 text-xs text-[var(--danger)]">{error}</li>
					) : loading && !results ? (
						<li className="px-3 py-2 text-xs text-[var(--text-muted)]">{t("ticketsDetail.picker.loading")}</li>
					) : results && results.length === 0 ? (
						<li className="px-3 py-2 text-xs text-[var(--text-muted)]">{t("ticketsDetail.picker.none")}</li>
					) : (
						(results ?? []).map((candidate) => (
							<li key={candidate.id} role="option" aria-selected={false}>
								<button
									type="button"
									className="flex w-full flex-col items-start gap-0.5 px-3 py-1.5 text-left hover:bg-[var(--surface-hover)]"
									onClick={() => {
										onPick(candidate);
										setOpen(false);
									}}
								>
									<span className="max-w-full truncate text-xs font-medium text-[var(--text-primary)]">
										{candidate.label || t("ticketsDetail.picker.hiddenTitle")}
									</span>
									<span className="max-w-full truncate text-[11px] text-[var(--text-muted)]">{describe(candidate)}</span>
								</button>
							</li>
						))
					)}
				</ul>
			) : null}
		</div>
	);
}
