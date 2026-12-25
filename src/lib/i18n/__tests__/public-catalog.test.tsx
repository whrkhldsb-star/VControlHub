import { render, screen } from "@testing-library/react";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { PUBLIC_GROUPS } from "../public-groups";
import { browserTranslations } from "../ui-catalogs.server";

describe("the dictionary of a page without a sign-in", () => {
  // The test set-up has loaded the whole dictionaries: a browser that opens such a page has not.
  let provider: typeof import("../provider");
  let useI18n: typeof import("../use-locale").useI18n;
  let entries: typeof import("../browser-translations");
  beforeEach(async () => {
    vi.resetModules();
    entries = await import("../browser-translations");
    provider = await import("../provider");
    ({ useI18n } = await import("../use-locale"));
  });
  const page = async (key: string, scope: "public" | "shell") => {
    const Say = () => <p>{useI18n().t(key)}</p>;
    await entries.loadBrowserCatalog("en", scope);
    render(<provider.I18nProvider initialLocale="en" scope={scope}><Say /></provider.I18nProvider>);
  };

  it("is a small part, and all such a page fetches", async () => {
    await page("publicStatus.footer", "public");
    expect(screen.getByText(browserTranslations.en["publicStatus.footer"]!)).toBeInTheDocument();
    expect(entries.loadedBrowserCatalog("en")).toBeUndefined();
    expect(JSON.stringify(entries.loadedBrowserCatalog("en", "public")).length).toBeLessThan(JSON.stringify(browserTranslations.en).length / 20);
  });

  it.each(["public", "shell"] as const)("fills in missing %s copy without displaying a key", async (scope) => {
    await page("serversPage.command.title", scope);
    expect(screen.queryByText("serversPage.command.title")).not.toBeInTheDocument();
    expect(await screen.findByText(browserTranslations.en["serversPage.command.title"]!)).toBeInTheDocument();
  });

  it("has what the client side of these pages and the shell around them says", () => {
    const filesOf = (path: string): string[] => !existsSync(path) ? [] : statSync(path).isDirectory()
      ? readdirSync(path).flatMap((name) => name === "__tests__" ? [] : filesOf(join(path, name)))
      : /\.tsx?$/.test(path) ? [path] : [];
    const missing = [
      ...["src/app/login", "src/app/share", "src/app/offline", "src/app/status/nodes", "src/app/status"].flatMap(filesOf),
      "src/app/error.tsx", "src/app/global-error.tsx", "src/app/not-found.tsx",
      ...["theme-toggle", "language-toggle", "pwa-register", "toast-provider", "skeleton", "lazy-panel", "confirm-dialog", "charts/time-series-chart", "ui/dialog", "page-shell", "route-error"]
        .flatMap((name) => filesOf(`src/components/${name}.tsx`)),
    ].flatMap((file) => {
      const source = readFileSync(file, "utf8");
      if (!/^\s*(?:\/\*[\s\S]*?\*\/\s*)?["']use client["']/.test(source)) return [];
      return [...source.matchAll(/(?:\bt\(\s*|[kK]ey=|[kK]ey: )["`]([a-zA-Z][\w-]*)\./g)].map((match) => match[1]!)
        .filter((group) => !(PUBLIC_GROUPS as readonly string[]).includes(group)).map((group) => `${file}: ${group}`);
    });
    expect([...new Set(missing)]).toEqual([]);
  });
});
