"use client";

/**
 * Active customer, at the top of the sidebar so it is always visible.
 *
 * Platform administrators pick one customer, or "all customers", and every
 * list follows that choice. A customer account always works inside its own
 * customer, so it only sees the name.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";

import { csrfFetch } from "@/lib/auth/csrf-client";
import { useGateRoute } from "@/lib/auth/use-gate-route";
import { useI18n } from "@/lib/i18n/use-locale";
import { getErrorMessage } from "@/lib/http/error-message";
import { CUSTOMERS_CHANGED_EVENT } from "@/lib/team/customers-changed";
import {
	beginScopeSwitchRelease,
	endScopeSwitchRelease,
	finishScopeSwitchRelease,
	formatActiveWorkSummary,
	getActiveWorkSnapshot,
} from "@/lib/forms/active-work-guard";
import { toggleSidebarCollapsed } from "@/lib/ui/shell-preferences";
import { UI_INPUT } from "@/lib/ui/classes";
import { cn } from "@/lib/ui/cn";
import { randomId } from "@/lib/ui/random-id";
import { useToast } from "./toast-provider";
import { Globe, Loader2 } from "./icons";
import { ActionButton } from "./action-button";
import { ConfirmDialog } from "./confirm-dialog";
import { Dialog } from "./ui/dialog";

type CustomerItem = { id: string; name: string };

/** Value of the "all customers" option; the API takes `null`. */
const ALL_CUSTOMERS = "";

/*
 * The active customer is one cookie for the whole browser, while every tab keeps showing the customer it was
 * rendered for. A switch is therefore announced to the other tabs (BroadcastChannel, with a localStorage write
 * as the fallback and for tabs that were frozen), and a tab that shows another customer is blocked until it reloads.
 */
export const CUSTOMER_SCOPE_CHANNEL = "vch-customer-scope";
export const CUSTOMER_SCOPE_STORAGE_KEY = "vch-customer-scope";
const CUSTOMER_SCOPE_LOCAL_EVENT = "vch-customer-scope-local";

export type CustomerScopeMessage = {
	/** The tab that switched; it never blocks itself. */
	tabId: string;
	userId: string;
	teamId: string | null;
	/** Customer name for the banner; null for "all customers". */
	name: string | null;
	at: number;
};

const TAB_ID = randomId();

export function parseCustomerScopeMessage(raw: unknown): CustomerScopeMessage | null {
	let value = raw;
	if (typeof value === "string") {
		try { value = JSON.parse(value); } catch { return null; }
	}
	if (!value || typeof value !== "object") return null;
	const message = value as Record<string, unknown>;
	if (typeof message.tabId !== "string" || typeof message.userId !== "string" || typeof message.at !== "number") return null;
	if (message.teamId !== null && typeof message.teamId !== "string") return null;
	return {
		tabId: message.tabId,
		userId: message.userId,
		teamId: message.teamId,
		name: typeof message.name === "string" ? message.name : null,
		at: message.at,
	};
}

/** Tell the other tabs of this browser that the active customer changed. */
export function announceCustomerScope(teamId: string | null, name: string | null): void {
	if (typeof window === "undefined") return;
	const message: CustomerScopeMessage = {
		tabId: TAB_ID,
		userId: document.documentElement.dataset.preferencesUser ?? "",
		teamId,
		name,
		at: Date.now(),
	};
	// This tab is the one that is up to date now: drop whatever another tab announced before.
	window.dispatchEvent(new CustomEvent(CUSTOMER_SCOPE_LOCAL_EVENT));
	try {
		const channel = new BroadcastChannel(CUSTOMER_SCOPE_CHANNEL);
		channel.postMessage(message);
		channel.close();
	} catch { /* No BroadcastChannel: the storage event below reaches the other tabs. */ }
	try {
		window.localStorage.setItem(CUSTOMER_SCOPE_STORAGE_KEY, JSON.stringify(message));
	} catch { /* Storage blocked (private mode): BroadcastChannel alone has to do. */ }
}

/** Whether a tab rendered for `renderedTeamId` is out of date after `message`. */
export function isCustomerScopeStale(message: CustomerScopeMessage | null, userId: string, renderedTeamId: string | null): boolean {
	return message !== null && message.tabId !== TAB_ID && message.userId === userId && message.teamId !== renderedTeamId;
}

/**
 * Blocks a tab whose pages were rendered for another customer than the one the session works in now.
 * `teamId` comes from the server render, so a reload (or any refresh that re-renders the layout) clears it.
 */
export function CustomerScopeGuard({ userId, teamId }: { userId: string; teamId: string | null }) {
	const { t } = useI18n();
	const reloadRef = useRef<HTMLButtonElement | null>(null);
	const [latest, setLatest] = useState<CustomerScopeMessage | null>(null);
	const [reloading, setReloading] = useState(false);

	useEffect(() => {
		const mountedAt = Date.now();
		const accept = (raw: unknown) => {
			const message = parseCustomerScopeMessage(raw);
			if (!message || message.tabId === TAB_ID || message.userId !== userId) return;
			setLatest((current) => (current && current.at > message.at ? current : message));
		};
		let channel: BroadcastChannel | null = null;
		try {
			channel = new BroadcastChannel(CUSTOMER_SCOPE_CHANNEL);
			channel.onmessage = (event) => accept(event.data);
		} catch { channel = null; }
		const onStorage = (event: StorageEvent) => {
			if (event.key === CUSTOMER_SCOPE_STORAGE_KEY && event.newValue) accept(event.newValue);
		};
		// A tab that was frozen or restored from the back/forward cache got neither event: read the last switch.
		// Switches from before this tab rendered are already part of what it shows.
		const recheck = () => {
			if (document.visibilityState === "hidden") return;
			try {
				const stored = parseCustomerScopeMessage(window.localStorage.getItem(CUSTOMER_SCOPE_STORAGE_KEY));
				if (stored && stored.at > mountedAt) accept(stored);
			} catch { /* Storage blocked. */ }
		};
		const clear = () => setLatest(null);
		window.addEventListener("storage", onStorage);
		window.addEventListener("pageshow", recheck);
		document.addEventListener("visibilitychange", recheck);
		window.addEventListener(CUSTOMER_SCOPE_LOCAL_EVENT, clear);
		return () => {
			channel?.close();
			window.removeEventListener("storage", onStorage);
			window.removeEventListener("pageshow", recheck);
			document.removeEventListener("visibilitychange", recheck);
			window.removeEventListener(CUSTOMER_SCOPE_LOCAL_EVENT, clear);
		};
	}, [userId]);

	const stale = isCustomerScopeStale(latest, userId, teamId);
	if (!stale || !latest) return null;
	const target = latest.teamId ? (latest.name ?? t("nav.customerLabel")) : t("nav.allCustomers");
	return (
		<Dialog
			open
			// Not dismissible: every write from this tab would land under the other customer.
			onClose={() => {}}
			busy
			closeOnBackdrop={false}
			role="alertdialog"
			initialFocusRef={reloadRef}
			backdrop="strong"
			panelProps={{ "data-testid": "customer-scope-stale" }}
			title={t("shell.customerScope.staleTitle")}
			description={t("shell.customerScope.staleDesc", { name: target })}
			footer={
				<ActionButton
					ref={reloadRef}
					variant="primary"
					loading={reloading}
					onClick={() => {
						setReloading(true);
						window.location.reload();
					}}
				>
					{t("shell.customerScope.reload")}
				</ActionButton>
			}
		/>
	);
}

export function CustomerSwitcher({ compact = false }: { compact?: boolean } = {}) {
	const gate = useGateRoute();
	const { t } = useI18n();
	const { addToast } = useToast();
	const router = useRouter();
	const [customers, setCustomers] = useState<CustomerItem[] | null>(null);
	const [currentTeamId, setCurrentTeamId] = useState<string | null>(null);
	const [switching, setSwitching] = useState(false);
	const [pendingSwitch, setPendingSwitch] = useState<{
		teamId: string | null;
		label: string;
		summary: string;
	} | null>(null);
	const [switchDialogError, setSwitchDialogError] = useState<string | null>(null);
	// A failed refresh keeps the last list the server confirmed: an empty list
	// would claim there are no customers at all.
	const [loadError, setLoadError] = useState<string | null>(null);
	const [retrying, setRetrying] = useState(false);
	const canList = gate.can("team:read");
	const isAdmin = gate.can("team:manage");
	const listRequest = useRef<AbortController | null>(null);

	const load = useCallback(async () => {
		listRequest.current?.abort();
		const controller = new AbortController();
		listRequest.current = controller;
		try {
			const data = await csrfFetch<{ teams: CustomerItem[]; currentTeamId: string | null }>("/api/teams", { signal: controller.signal });
			if (controller.signal.aborted) return;
			setCustomers(data.teams ?? []);
			setCurrentTeamId(data.currentTeamId ?? null);
			setLoadError(null);
		} catch (err) {
			if (!controller.signal.aborted) setLoadError(getErrorMessage(err, t("nav.customerLoadFailed")));
		} finally {
			if (listRequest.current === controller) listRequest.current = null;
		}
	}, [t]);

	async function retry() {
		setRetrying(true);
		try {
			await load();
		} finally {
			setRetrying(false);
		}
	}

	useEffect(() => {
		if (!canList) return;
		// Request lifecycle owns this state; setState lands in the async callbacks.
		// eslint-disable-next-line react-hooks/set-state-in-effect
		void load();
		const reload = () => void load();
		window.addEventListener(CUSTOMERS_CHANGED_EVENT, reload);
		return () => {
			window.removeEventListener(CUSTOMERS_CHANGED_EVENT, reload);
			listRequest.current?.abort();
		};
	}, [canList, load]);

	async function performSwitch(teamId: string | null, fromDialog: boolean) {
		if (teamId === currentTeamId || switching) return;
		setSwitching(true);
		setSwitchDialogError(null);
		beginScopeSwitchRelease();
		try {
			await csrfFetch("/api/teams/switch", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ teamId }),
			});
			listRequest.current?.abort();
			setCurrentTeamId(teamId);
			setPendingSwitch(null);
			finishScopeSwitchRelease();
			announceCustomerScope(teamId, teamId ? (customers?.find((customer) => customer.id === teamId)?.name ?? null) : null);
			// Customer-scoped server components read the selection per request.
			router.refresh();
		} catch (err) {
			endScopeSwitchRelease();
			const message = getErrorMessage(err, t("nav.customerSwitchFailed"));
			if (fromDialog) setSwitchDialogError(message);
			else addToast("error", message);
		} finally {
			setSwitching(false);
		}
	}

	function handleSwitch(value: string) {
		const teamId = value === ALL_CUSTOMERS ? null : value;
		if (teamId === currentTeamId || switching) return;
		const snapshot = getActiveWorkSnapshot();
		if (snapshot.hasAny) {
			const label = teamId
				? (customers?.find((customer) => customer.id === teamId)?.name ?? t("nav.customerLabel"))
				: t("nav.allCustomers");
			setSwitchDialogError(null);
			setPendingSwitch({
				teamId,
				label,
				summary: formatActiveWorkSummary(snapshot, t),
			});
			return;
		}
		void performSwitch(teamId, false);
	}

	if (!canList) return null;
	if (compact) {
		if (!customers) return null;
		const activeName = isAdmin
			? (currentTeamId
				? (customers.find((customer) => customer.id === currentTeamId)?.name ?? t("nav.customerLabel"))
				: t("nav.allCustomers"))
			: (customers[0]?.name ?? null);
		if (!activeName) return null;
		const initial = activeName.trim().slice(0, 1);
		const compactLabel = t("nav.customerCompactTitle", { name: activeName });
		if (!isAdmin) {
			return (
				<div className="flex justify-center px-1.5 pb-2">
					<span
						data-tile=""
						title={compactLabel}
						aria-label={compactLabel}
						className="flex h-8 w-8 items-center justify-center text-xs font-semibold text-[var(--text-primary)]"
					>
						{initial}
					</span>
				</div>
			);
		}
		return (
			<div className="flex justify-center px-1.5 pb-2">
				<button
					type="button"
					data-tile=""
					onClick={toggleSidebarCollapsed}
					title={compactLabel}
					aria-label={compactLabel}
					className="flex h-8 w-8 cursor-pointer items-center justify-center text-xs font-semibold text-[var(--text-primary)] transition hover:bg-[var(--surface-hover)]"
				>
					{currentTeamId ? initial : <Globe size={15} aria-hidden="true" />}
				</button>
			</div>
		);
	}
	const errorRow = loadError ? (
		<div role="alert" className="flex min-w-0 items-center gap-1.5 px-2.5 pb-2 text-[11px] leading-4 text-[var(--danger)]">
			<span className="min-w-0 flex-1 truncate" title={loadError}>{t("nav.customerLoadFailed")}</span>
			<ActionButton size="xs" variant="ghost" loading={retrying} onClick={() => void retry()}>
				{t("common.retry")}
			</ActionButton>
		</div>
	) : null;
	if (customers === null && errorRow) return errorRow;
	if (customers === null) {
		return (
			<div className="flex items-center px-2.5 py-2 text-xs text-[var(--text-muted)]" aria-hidden="true">
				<Loader2 size={14} className="animate-spin" />
			</div>
		);
	}

	if (!isAdmin) {
		const own = customers[0];
		return (
			<>
				{own ? (
					<div className="px-2.5 pb-2">
						<span className="block text-[11px] text-[var(--text-muted)]">{t("nav.customerLabel")}</span>
						<span className="block truncate text-[13px] font-medium text-[var(--text-primary)]" title={own.name}>{own.name}</span>
					</div>
				) : null}
				{errorRow}
			</>
		);
	}

	return (
		<>
			<div className="px-2.5 pb-2">
				<label className="block">
					<span className="mb-1 block text-[11px] text-[var(--text-muted)]">{t("nav.customerLabel")}</span>
					<span className="relative flex min-w-0 items-center">
						<select
							value={currentTeamId ?? ALL_CUSTOMERS}
							disabled={switching}
							aria-label={t("nav.customerLabel")}
							onChange={(event) => handleSwitch(event.target.value)}
							className={cn(UI_INPUT, "h-8 cursor-pointer truncate py-1 pl-2.5 text-[13px] disabled:opacity-60")}
						>
							<option value={ALL_CUSTOMERS}>{t("nav.allCustomers")}</option>
							{customers.map((customer) => <option key={customer.id} value={customer.id}>{customer.name}</option>)}
						</select>
						{switching ? <Loader2 size={12} className="absolute right-7 animate-spin text-[var(--text-muted)]" aria-hidden /> : null}
					</span>
				</label>
			</div>
			{errorRow}
			<ConfirmDialog
				open={pendingSwitch !== null}
				title={t("nav.customerSwitchConfirmTitle", { name: pendingSwitch?.label ?? "" })}
				description={pendingSwitch ? t("nav.customerSwitchConfirmDesc", { name: pendingSwitch.label, items: pendingSwitch.summary }) : undefined}
				cancelLabel={t("common.cancel")}
				confirmLabel={t("nav.customerSwitchConfirmButton")}
				busy={switching}
				error={switchDialogError}
				closeOnBackdrop={false}
				onCancel={() => {
					if (switching) return;
					setPendingSwitch(null);
					setSwitchDialogError(null);
				}}
				onConfirm={() => {
					if (!pendingSwitch) return;
					void performSwitch(pendingSwitch.teamId, true);
				}}
			/>
		</>
	);
}
