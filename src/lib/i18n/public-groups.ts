/**
 * The groups of entries a page can show in the browser before anybody has signed in: the status board, the second
 * factor, a share, an error page and the shell around them. Such a page is sent these alone, a twentieth of the
 * dictionary. An entry from any other group makes the browser fetch the whole one.
 */
export const PUBLIC_GROUPS = ["publicStatus", "login", "common", "theme", "languageToggle", "pwa", "ux", "error", "notFound"] as const;

export function catalogEntries(catalog: Readonly<Record<string, string>>, groups: ReadonlySet<string>): Record<string, string> {
  return Object.fromEntries(Object.entries(catalog).filter(([key]) => groups.has(key.slice(0, key.indexOf(".")))));
}
