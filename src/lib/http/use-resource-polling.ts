"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { useI18n } from "@/lib/i18n/use-locale";

export type ResourcePollingState<T> = {
	/** Latest successfully-fetched data, or null before the first success. */
	data: T | null;
	/** True only during the very first load (no data yet). */
	loading: boolean;
	/** True while a refresh is in flight after data already exists. */
	refreshing: boolean;
	/** Error message from the most recent failed fetch, or null. */
	error: string | null;
	/** Imperatively trigger a fetch now (e.g. a manual "refresh" button). */
	refresh: () => Promise<void>;
	/** Replace the data locally without a fetch (optimistic updates). */
	setData: (next: T | null | ((current: T | null) => T | null)) => void;
};

export type UseResourcePollingOptions<T> = {
	/** Keep this stable. Changing it aborts and supersedes the previous request. */
	fetcher: (signal: AbortSignal) => Promise<T>;
	/** Seconds after a request settles. Zero means initial load and manual refresh only. */
	intervalSeconds: number;
	/** Disabled resources are idle, but can still be refreshed manually. */
	enabled?: boolean;
	/** Read once on mount or a new fetcher even when polling is initially disabled. */
	initialFetchWhenDisabled?: boolean;
	/** Pause timers in hidden tabs and refresh on return. Defaults to true. */
	pauseWhenHidden?: boolean;
	/** Double the delay on consecutive failures up to this limit. Defaults to a fixed interval. */
	maxBackoffSeconds?: number;
	/** Only results belonging to the current generation reach these callbacks. */
	onSuccess?: (data: T) => void;
	onError?: (error: unknown) => void;
	getErrorMessage?: (error: unknown) => string;
};

function defaultErrorMessage(error: unknown, fallback: string): string {
	if (error instanceof Error && error.message.trim()) return error.message;
	if (typeof error === "string" && error.trim()) return error;
	return fallback;
}

type Poller = {
	refresh: () => Promise<void>;
	schedule: () => void;
};

export function useResourcePolling<T>(options: UseResourcePollingOptions<T>): ResourcePollingState<T> {
	const {
		fetcher, enabled = true, initialFetchWhenDisabled = false,
		intervalSeconds, pauseWhenHidden = true, maxBackoffSeconds,
	} = options;
	const { t } = useI18n();
	const [data, setData] = useState<T | null>(null);
	const [fetching, setFetching] = useState(enabled || initialFetchWhenDisabled);
	const [error, setError] = useState<string | null>(null);
	const poller = useRef<Poller | null>(null);
	const previous = useRef({ enabled, fetcher });
	const latest = useRef({ options, t });
	useEffect(() => {
		latest.current = { options, t };
	});

	const refresh = useCallback(async () => {
		await poller.current?.refresh();
	}, []);

	useEffect(() => {
		// Each generation owns its queue, timer and signal. An obsolete fetcher may
		// ignore abort or never settle, so it cannot hold up the next generation.
		const controller = new AbortController();
		const { signal } = controller;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let running = false;
		let queued = false;
		let failures = 0;

		function schedule() {
			clearTimeout(timer);
			const { intervalSeconds: interval, pauseWhenHidden: pause = true, maxBackoffSeconds: cap } = latest.current.options;
			if (signal.aborted || running || !enabled || interval <= 0) return;
			if (pause && document.visibilityState === "hidden") return;
			const delay = Math.min(interval * 2 ** failures, Math.max(interval, cap ?? interval));
			timer = setTimeout(() => { void run(); }, delay * 1000);
		}

		async function run() {
			if (signal.aborted) return;
			if (running) {
				queued = true;
				return;
			}
			clearTimeout(timer);
			running = true;
			setFetching(true);
			do {
				queued = false;
				try {
					const next = await fetcher(signal);
					if (signal.aborted) return;
					if (queued) continue;
					failures = 0;
					setData(next);
					setError(null);
					latest.current.options.onSuccess?.(next);
				} catch (cause) {
					if (signal.aborted) return;
					if (queued) continue;
					failures++;
					const { options: current, t: translate } = latest.current;
					setError(current.getErrorMessage?.(cause) ?? defaultErrorMessage(cause, translate("common.requestFailed")));
					current.onError?.(cause);
				}
			} while (queued && !signal.aborted);
			if (signal.aborted) return;
			running = false;
			setFetching(false);
			schedule();
		}

		poller.current = { refresh: run, schedule };
		const initialRead = initialFetchWhenDisabled && (!previous.current.enabled || previous.current.fetcher !== fetcher);
		previous.current = { enabled, fetcher };
		if (enabled || initialRead) void run();
		else setFetching(false);
		return () => {
			poller.current = null;
			controller.abort();
			clearTimeout(timer);
		};
	}, [enabled, fetcher, initialFetchWhenDisabled]);

	// Changing only the cadence must not replace the current fetch or start a second initial read.
	useEffect(() => {
		poller.current?.schedule();
		if (!enabled || !pauseWhenHidden || intervalSeconds <= 0) return;
		const onVisibility = () => {
			if (document.visibilityState === "hidden") poller.current?.schedule();
			else void refresh();
		};
		document.addEventListener("visibilitychange", onVisibility);
		return () => document.removeEventListener("visibilitychange", onVisibility);
	}, [enabled, intervalSeconds, maxBackoffSeconds, pauseWhenHidden, refresh]);

	return { data, loading: fetching && data === null, refreshing: fetching && data !== null, error, refresh, setData };
}
