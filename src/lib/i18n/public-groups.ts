/**
 * The groups of entries a page can show in the browser before anybody has signed in: the status board, the second
 * factor, a share, an error page and the shell around them. Such a page is sent these alone, a twentieth of the
 * dictionary. An entry that is missing after all makes the browser fetch the whole one (`I18nProvider`).
 */
export const PUBLIC_GROUPS = ["publicStatus", "login", "common", "theme", "languageToggle", "pwa", "ux", "error", "notFound"] as const;

const isPublicKey = (key: string) => (PUBLIC_GROUPS as readonly string[]).includes(key.slice(0, key.indexOf(".")));

export function publicEntries(catalog: Readonly<Record<string, string>>): Record<string, string> {
  return Object.fromEntries(Object.entries(catalog).filter(([key]) => isPublicKey(key)));
}
