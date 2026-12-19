"use client";

/**
 * VPS 自动探测设置 — 客户端 Context，数据源从 localStorage 迁到 /api/preferences。
 *
 * 背景：
 *   - 旧实现：控件放在 /servers 页面内，enabled/intervalSec 存 localStorage
 *     (每浏览器独立，跨设备不共享)。
 *   - 新实现：设置由 /preferences 页面统一管理（持久化到 User.preferences
 *     JSON 字段），本 context 改为只读消费者 + 同步写入回 /api/preferences。
 *     跨浏览器 / 跨设备同步，且跟"自动刷新间隔"放同一处编辑。
 *
 * 该 Context 只承载"设置"，不集中管理 fetch；每张卡片仍各自调用
 * /api/servers/monitor，沿用既有失败/成功状态机。
 */

import {
	createContext,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
	type ReactNode,
} from "react";

import { readUserPreferencesCache, USER_PREFERENCES_CHANGED_EVENT, writeUserPreferencesCache } from "@/lib/preferences/browser-cache";
import { preferencesStorageKey } from "@/lib/preferences/cache-scope";
import { api } from "@/lib/http/api-client";
import { useToast } from "@/components/toast-provider";
import { useI18n } from "@/lib/i18n/use-locale";
import { DEFAULT_AUTO_PROBE_INTERVAL_SEC, normalizeAutoProbeIntervalSec } from "@/lib/settings/preference-intervals";
import type { UserPreferences } from "@/lib/settings/user-preferences";

type AutoProbeContextValue = {
	enabled: boolean;
	intervalSec: number;
	setEnabled: (next: boolean) => void;
	setIntervalSec: (next: number) => void;
	/** Windows 节点：RDP 连通性自动探测（手动按钮不受影响）。 */
	rdpEnabled: boolean;
	setRdpEnabled: (next: boolean) => void;
	/** Hydrated=true 表示已从 /api/preferences 读到真值，可以开始触发自动探测。 */
	hydrated: boolean;
};

const AutoProbeContext = createContext<AutoProbeContextValue | null>(null);

const DEFAULT_ENABLED = true;
const DEFAULT_RDP_ENABLED = true;

export function AutoProbeProvider({ children }: { children: ReactNode }) {
	// SSR / 首屏使用默认值，避免 hydration mismatch。
	const [enabled, setEnabledState] = useState<boolean>(DEFAULT_ENABLED);
	const [intervalSec, setIntervalSecState] = useState<number>(DEFAULT_AUTO_PROBE_INTERVAL_SEC);
	const [rdpEnabled, setRdpEnabledState] = useState<boolean>(DEFAULT_RDP_ENABLED);
	const [hydrated, setHydrated] = useState(false);
	// Latest values for the optimistic setters' rollback (they no longer read `prev` inside an updater).
	const enabledRef = useRef(enabled);
	const intervalSecRef = useRef(intervalSec);
	const rdpEnabledRef = useRef(rdpEnabled);
	useEffect(() => { enabledRef.current = enabled; }, [enabled]);
	useEffect(() => { intervalSecRef.current = intervalSec; }, [intervalSec]);
	useEffect(() => { rdpEnabledRef.current = rdpEnabled; }, [rdpEnabled]);
	const { addToast } = useToast();
	const { t } = useI18n();

	useEffect(() => {
		let cancelled = false;
		let changed = false;
		const apply = (preferences: UserPreferences | null) => {
			setEnabledState(preferences?.autoProbeEnabled ?? false);
			setRdpEnabledState(preferences?.rdpAutoProbe ?? false);
			setIntervalSecState(normalizeAutoProbeIntervalSec(preferences?.autoProbeIntervalSec, DEFAULT_AUTO_PROBE_INTERVAL_SEC));
			setHydrated(true);
		};
		const onChange = (event: Event) => {
			if (event instanceof StorageEvent && event.key !== preferencesStorageKey() && event.key !== null) return;
			changed = true;
			apply(readUserPreferencesCache());
		};
		window.addEventListener(USER_PREFERENCES_CHANGED_EVENT, onChange);
		window.addEventListener("storage", onChange);
		void api.get<Partial<UserPreferences>>("/api/preferences").then(data => {
			if (!cancelled && !changed) apply(writeUserPreferencesCache(data, { notify: false }));
		}).catch(() => {
			if (!cancelled && !changed) apply(readUserPreferencesCache());
		});
		return () => {
			cancelled = true;
			window.removeEventListener(USER_PREFERENCES_CHANGED_EVENT, onChange);
			window.removeEventListener("storage", onChange);
		};
	}, []);

	const setEnabled = useCallback(
		(next: boolean) => {
			// Optimistic UI + rollback on persist failure so session state
			// cannot drift from /api/preferences across tabs/reloads.
			// Optimistic update, persisted outside the updater: a request inside a setState
			// updater ran twice under StrictMode. The previous value for rollback comes from a ref.
			const prev = enabledRef.current;
			setEnabledState(next);
			void (async () => {
				try {
					writeUserPreferencesCache(await api.put<UserPreferences>("/api/preferences", { autoProbeEnabled: next }));
				} catch {
					setEnabledState(prev);
					addToast("error", t("serversPage.autoProbe.saveFailed"));
				}
			})();
		},
		[addToast, t],
	);

	const setIntervalSec = useCallback(
		(next: number) => {
			const normalized = normalizeAutoProbeIntervalSec(next, DEFAULT_AUTO_PROBE_INTERVAL_SEC);
			// Optimistic update, persisted outside the updater: a request inside a setState
			// updater ran twice under StrictMode. The previous value for rollback comes from a ref.
			const prev = intervalSecRef.current;
			setIntervalSecState(normalized);
			void (async () => {
				try {
					writeUserPreferencesCache(await api.put<UserPreferences>("/api/preferences", { autoProbeIntervalSec: normalized }));
				} catch {
					setIntervalSecState(prev);
					addToast("error", t("serversPage.autoProbe.saveFailed"));
				}
			})();
		},
		[addToast, t],
	);

	const setRdpEnabled = useCallback(
		(next: boolean) => {
			// Optimistic update, persisted outside the updater: a request inside a setState
			// updater ran twice under StrictMode. The previous value for rollback comes from a ref.
			const prev = rdpEnabledRef.current;
			setRdpEnabledState(next);
			void (async () => {
				try {
					writeUserPreferencesCache(await api.put<UserPreferences>("/api/preferences", { rdpAutoProbe: next }));
				} catch {
					setRdpEnabledState(prev);
					addToast("error", t("serversPage.autoProbe.saveFailed"));
				}
			})();
		},
		[addToast, t],
	);

	const value = useMemo<AutoProbeContextValue>(
		() => ({ enabled, intervalSec, setEnabled, setIntervalSec, rdpEnabled, setRdpEnabled, hydrated }),
		[enabled, intervalSec, setEnabled, setIntervalSec, rdpEnabled, setRdpEnabled, hydrated],
	);

	return <AutoProbeContext.Provider value={value}>{children}</AutoProbeContext.Provider>;
}

/**
 * 在 Provider 之外调用时返回一份“禁用”的快照，让卡片在没有 Provider 的
 * 测试或老页面里静默退化为旧行为。
 */
export function useAutoProbeSettings(): AutoProbeContextValue {
	const ctx = useContext(AutoProbeContext);
	if (ctx) return ctx;
	return {
		enabled: false,
		intervalSec: DEFAULT_AUTO_PROBE_INTERVAL_SEC,
		setEnabled: () => undefined,
		setIntervalSec: () => undefined,
		rdpEnabled: false,
		setRdpEnabled: () => undefined,
		hydrated: false,
	};
}
