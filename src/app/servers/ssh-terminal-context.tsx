"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useReducer, type ReactNode } from "react";
import { SshTerminalManager, type SshTerminalTab } from "@/components/ssh-terminal-manager";
import type { SshTerminalOperatingSystem, TerminalStatus } from "@/components/ssh-terminal-types";
import { registerActiveWork } from "@/lib/forms/active-work-guard";

/* ------------------------------------------------------------------ */
/* SshTerminalProvider — global multi-tab SSH terminal state          */
/* ------------------------------------------------------------------ */

type SshTerminalContextValue = {
	/** Open a terminal tab for a server. If already open, switch to it. */
	openTerminal: (server: {
		serverId: string;
		serverName: string;
		host: string;
		operatingSystem?: SshTerminalOperatingSystem;
	}) => void;
	/** Open a Windows remote desktop tab in the same workbench. If already open, switch to it. */
	openRemoteDesktop: (server: { serverId: string; serverName: string; host: string }) => void;
	/** Whether any terminal tabs are open. */
	isOpen: boolean;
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
			const existingIdx = state.tabs.findIndex((t) => t.serverId === action.server.serverId && (t.kind ?? "ssh") === action.kind);
			if (existingIdx >= 0) {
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
	}) => {
		dispatch({ type: "open", kind: "ssh", server });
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

	const value = useMemo<SshTerminalContextValue>(
		() => ({ openTerminal, openRemoteDesktop, isOpen: state.tabs.length > 0 }),
		[openTerminal, openRemoteDesktop, state.tabs.length],
	);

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
