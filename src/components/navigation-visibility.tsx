"use client";

import { createContext, useContext, useEffect, useMemo, useRef, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { writeLocalStorageValue } from "@/lib/browser-storage";
import { navGroups } from "./nav-items";

/** Filter navigation destinations only. Breadcrumbs and page titles use the full catalogue. */
function navigationFor(hiddenPages: readonly string[]) {
  const hidden = new Set(hiddenPages);
  const shown = ({ href }: { href: string }) => !hidden.has(href.split(/[?#]/)[0]!);
  const groups = navGroups
    .map((group) => ({ ...group, items: group.items.filter(shown) }))
    .filter((group) => group.items.length > 0);
  return { shown, groups };
}

const allPages = navigationFor([]);
const NavigationContext = createContext(allPages);

export function NavigationVisibilityProvider({ hiddenPages, children }: {
  hiddenPages?: readonly string[];
  children: ReactNode;
}) {
  const navigation = useMemo(() => hiddenPages?.length ? navigationFor(hiddenPages) : allPages, [hiddenPages]);
  return <NavigationContext.Provider value={navigation}>{children}</NavigationContext.Provider>;
}

export function useNavigationVisibility() {
  return useContext(NavigationContext);
}

const NAVIGATION_CHANGED = "vch:navigation-changed";

/** Only the signal crosses tabs. Each tab gets the installation's list from its own server render. */
export function announceNavigationChange() {
  writeLocalStorageValue(NAVIGATION_CHANGED, String(Date.now()));
}

/** App Router keeps the layout across navigations. Refresh it once after a save in another tab. */
export function useNavigationRefresh(pathname: string) {
  const router = useRouter();
  const stale = useRef(false);
  useEffect(() => {
    const changed = (event: StorageEvent) => {
      if (event.key === NAVIGATION_CHANGED) stale.current = true;
    };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, []);
  useEffect(() => {
    if (!stale.current) return;
    stale.current = false;
    router.refresh();
  }, [pathname, router]);
}
