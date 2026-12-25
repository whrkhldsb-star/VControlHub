/** Optional pages in sidebar order, with their names for the settings diff and the audit log. */
export const OPTIONAL_NAV_PAGES: ReadonlyMap<string, string> = new Map([
  ["/announcements", "nav.announcements"],
  ["/vps-status", "nav.vps-status"],
  ["/traffic", "nav.traffic"],
  ["/cost-summary", "nav.cost-summary"],
  ["/downloads", "nav.downloads"],
  ["/shares", "nav.share-links"],
  ["/media", "nav.media"],
  ["/image-bed", "nav.image-bed"],
  ["/quick-services", "nav.quickservice"],
  ["/docker", "nav.docker"],
  ["/deployments", "nav.deployments"],
  ["/templates", "nav.command-templates"],
  ["/snippets", "nav.snippets"],
  ["/scheduled-tasks", "nav.scheduled-tasks"],
  ["/playbooks", "nav.playbooks"],
  ["/ai", "nav.ai"],
  ["/ai-ops", "nav.ai-ops"],
  ["/knowledge", "nav.knowledge"],
  ["/tickets", "nav.tickets"],
  ["/itsm", "nav.itsm"],
  ["/status", "nav.status"],
  ["/public-status", "nav.publicStatusAdmin"],
  ["/api-tokens", "nav.api-tokens"],
  ["/api-docs", "nav.api-docs"],
]);

/** A removed page is forgotten on read. A fixed order makes undoing a choice restore the saved value. */
export function hiddenNavigationPages(value: string | readonly string[]): string[] {
  const hidden = new Set(typeof value === "string" ? value.split(",").map((page) => page.trim()) : value);
  return [...OPTIONAL_NAV_PAGES.keys()].filter((href) => hidden.has(href));
}

export function hiddenPageNames(value: string, t: (key: string) => string): string {
  const pages = hiddenNavigationPages(value);
  return pages.length
    ? pages.map((href) => t(OPTIONAL_NAV_PAGES.get(href)!)).join(t("common.listSeparator"))
    : t("settingsClient.navigation.noneHidden");
}
