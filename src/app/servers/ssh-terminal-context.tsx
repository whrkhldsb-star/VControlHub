"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, type ReactNode } from "react";
import dynamic from "next/dynamic";
import type { SshTerminalTab } from "@/components/ssh-terminal-manager";
import { PanelLoading, retryPanel } from "@/components/lazy-panel";
import type { SshTerminalOperatingSystem, TerminalStatus } from "@/components/ssh-terminal-types";
import { registerActiveWork } from "@/lib/forms/active-work-guard";

const loadManager = () => import("@/components/ssh-terminal-manager").then(module => module.SshTerminalManager);
const SshTerminalManager = dynamic(() => loadManager().catch(() => retryPanel(loadManager)), { loading: PanelLoading });

/* ------------------------------------------------------------------ */
/* SshTerminalProvider — global multi-tab SSH terminal state          */
/* ------------------------------------------------------------------ */

type SshTerminalContextValue = {
	/**
	 * Open a terminal tab for a server. If already open, switch to it — unless `newSession` asks for another shell
	 * on the same server, which opens a tab of its own next to the first.
	 */
	openTerminal: (server: {
		serverId: string;
		serverName: string;
		host: string;
		operatingSystem?: SshTerminalOperatingSystem;
	}, options?: { newSession?: boolean }) => void;
	/** Open a Windows remote desktop tab in the same workbench. If already open, switch to it. */
	openRemoteDesktop: (server: { serverId: string; serverName: string; host: string }) => void;
	/** Whether any terminal tabs are open. */
	isOpen: boolean;
	/** Whether a terminal (SSH) tab of this server is open: a second session is offered then. */
	hasTerminal: (serverId: string) => boolean;
};

const SshTerminalContext = createContext<SshTerminalContextValue | null>(null);

export function useSshTerminal() {
	const ctx = useContext(SshTerminalContext);
	if (!ctx) throw new Error("useSshTerminal must be used within SshTerminalProvider");
	return ctx;
}

/** The workbench when one is mounted (the app shell), else null. */
export function useOptionalSshTerminal() {
	return useContext(SshTerminalContext);
}

let tabNonce = 0;

export type TerminalState = {
	tabs: SshTerminalTab[];
	activeTabIndex: number;
	/** The workbench is folded to its pill. Every open request unfolds it. */
	minimized: boolean;
	/** Counts open requests, so one for the tab that is already active is still seen by the workbench. */
	openSeq: number;
};

export type TerminalAction =
	| { type: "minimize"; minimized: boolean }
	| {
			type: "open";
			kind: "ssh" | "rdp";
			server: {
				serverId: string;
				serverName: string;
				host: string;
				operatingSystem?: SshTerminalOperatingSystem;
			};
			/** Another shell on a server that already has a terminal tab (SSH only). */
			newSession?: boolean;
	  }
	| { type: "close"; index: number }
	| { type: "closeAll" }
	| { type: "select"; index: number }
	| { type: "status"; tabId: string; status: TerminalStatus };

export const INITIAL_TERMINAL_STATE: TerminalState = { tabs: [], activeTabIndex: 0, minimized: false, openSeq: 0 };

export function terminalReducer(state: TerminalState, action: TerminalAction): TerminalState {
	switch (action.type) {
		case "minimize":
			return state.minimized === action.minimized ? state : { ...state, minimized: action.minimized };
		case "open": {
			// Opening always shows the workbench and counts as a request: with the workbench folded (or the tab
			// already active) returning the same state made the click do nothing visible.
			const shown = { minimized: false, openSeq: state.openSeq + 1 };
			const sameServer = state.tabs.filter((t) => t.serverId === action.server.serverId && (t.kind ?? "ssh") === action.kind);
			// The default is one tab per server (a second click focuses it). "New session" opens another shell of an
			// SSH server beside it; a remote desktop stays one per server (Windows would hand the same session over).
			const anotherShell = action.newSession === true && action.kind === "ssh" && sameServer.length > 0;
			const existingIdx = state.tabs.findIndex((t) => t.serverId === action.server.serverId && (t.kind ?? "ssh") === action.kind);
			if (existingIdx >= 0 && !anotherShell) {
				return { ...state, ...shown, activeTabIndex: existingIdx };
			}
			const newTab: SshTerminalTab = {
				id: `${action.kind === "rdp" ? "rdp-" : ""}${action.server.serverId}-${++tabNonce}`,
				kind: action.kind,
				serverId: action.server.serverId,
				serverName: action.server.serverName,
				host: action.server.host,
				operatingSystem: action.server.operatingSystem,
				status: "connecting",
				...(anotherShell && {
					// Numbered after the highest open one, so closing #2 of three does not make two tabs #3.
					sessionOrdinal: Math.max(...sameServer.map((t) => t.sessionOrdinal ?? 1)) + 1,
					freshSession: true,
				}),
			};
			return {
				...shown,
				tabs: [...state.tabs, newTab],
				activeTabIndex: state.tabs.length,
			};
		}
		case "close": {
			const { index } = action;
			if (index < 0 || index >= state.tabs.length) return state;
			const next = state.tabs.filter((_, i) => i !== index);
			if (next.length === 0) {
				return { ...state, tabs: [], activeTabIndex: 0, minimized: false };
			}
			let activeTabIndex = state.activeTabIndex;
			if (index < state.activeTabIndex) activeTabIndex = state.activeTabIndex - 1;
			else if (index === state.activeTabIndex) {
				activeTabIndex = Math.min(state.activeTabIndex, next.length - 1);
			}
			return { ...state, tabs: next, activeTabIndex };
		}
		case "closeAll":
			return { ...state, tabs: [], activeTabIndex: 0, minimized: false };
		case "select": {
			if (action.index < 0 || action.index >= state.tabs.length) return state;
			if (action.index === state.activeTabIndex) return state;
			return { ...state, activeTabIndex: action.index };
		}
		case "status": {
			// Match by tab id, not array index: a ws.onclose → setStatus →
			// dispatch that fires between a "close" dispatch and the re-render
			// would otherwise write the old index — which now points at a
			// different tab after the shift.
			const index = state.tabs.findIndex((tab) => tab.id === action.tabId);
			if (index < 0) return state;
			const { status } = action;
			const tab = state.tabs[index]!;
			if (tab.status === status) return state;
			const next = [...state.tabs];
			next[index] = { ...tab, status };
			return { ...state, tabs: next };
		}
		default:
			return state;
	}
}

export function SshTerminalProvider({ children }: { children: ReactNode }) {
	const [state, dispatch] = useReducer(terminalReducer, INITIAL_TERMINAL_STATE);

	useEffect(() => {
		if (state.tabs.length === 0) return;
		return registerActiveWork("terminal", state.tabs.length);
	}, [state.tabs.length]);

	const openTerminal = useCallback((server: {
		serverId: string;
		serverName: string;
		host: string;
		operatingSystem?: SshTerminalOperatingSystem;
	}, options?: { newSession?: boolean }) => {
		dispatch({ type: "open", kind: "ssh", server, newSession: options?.newSession === true });
	}, []);

	const openRemoteDesktop = useCallback((server: { serverId: string; serverName: string; host: string }) => {
		dispatch({ type: "open", kind: "rdp", server: { ...server, operatingSystem: "WINDOWS" } });
	}, []);

	const closeTab = useCallback((index: number) => {
		dispatch({ type: "close", index });
	}, []);

	const closeAll = useCallback(() => {
		dispatch({ type: "closeAll" });
	}, []);

	const handleMinimizedChange = useCallback((minimized: boolean) => {
		dispatch({ type: "minimize", minimized });
	}, []);

	const handleStatusChange = useCallback((tabId: string, status: TerminalStatus) => {
		dispatch({ type: "status", tabId, status });
	}, []);

	// Servers with a terminal tab open, as one string so the context changes only when that set does.
	const terminalServers = state.tabs.filter((tab) => (tab.kind ?? "ssh") === "ssh").map((tab) => tab.serverId).join("\n");
	const value = useMemo<SshTerminalContextValue>(() => {
		const open = new Set(terminalServers ? terminalServers.split("\n") : []);
		return { openTerminal, openRemoteDesktop, isOpen: state.tabs.length > 0, hasTerminal: (serverId: string) => open.has(serverId) };
	}, [openTerminal, openRemoteDesktop, state.tabs.length, terminalServers]);

	return (
		<SshTerminalContext.Provider value={value}>
			{children}
			{state.tabs.length > 0 && (
				<SshTerminalManager
					tabs={state.tabs}
					activeTabIndex={Math.min(state.activeTabIndex, state.tabs.length - 1)}
					onTabSelect={(index) => dispatch({ type: "select", index })}
					onTabClose={closeTab}
					onClose={closeAll}
					onStatusChange={handleStatusChange}
					minimized={state.minimized}
					onMinimizedChange={handleMinimizedChange}
					openSeq={state.openSeq}
				/>
			)}
		</SshTerminalContext.Provider>
	);
}
