import { act, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { startTransition, Suspense, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { browserTranslations } from "../ui-catalogs.server";

vi.mock("next/navigation", () => ({ usePathname: () => window.location.pathname }));

describe("signed-in browser catalogs", () => {
  let entries: typeof import("../browser-translations");
  let provider: typeof import("../provider");
  let hooks: typeof import("../use-locale");
  let areas: typeof import("../catalogs/areas").areaLoaders;

  beforeEach(async () => {
    vi.resetModules();
    entries = await import("../browser-translations");
    provider = await import("../provider");
    hooks = await import("../use-locale");
    ({ areaLoaders: areas } = await import("../catalogs/areas"));
  });

  afterEach(() => { vi.restoreAllMocks(); });

  function Shell() {
    const { t } = hooks.useI18n();
    const [open, setOpen] = useState(false);
    return <button onClick={() => setOpen(true)}>{t(open ? "common.close" : "common.save")}</button>;
  }

  function Copy({ name }: { name: string }) {
    return <p>{hooks.useI18n().t(name)}</p>;
  }

  function page(path: string, key: string) {
    window.history.replaceState(null, "", path);
    return (
      <provider.I18nProvider initialLocale="en">
        <Shell />
        <Suspense fallback={<span role="status" />}>
          <provider.PageCatalog><Copy name={key} /></provider.PageCatalog>
        </Suspense>
      </provider.I18nProvider>
    );
  }

  function delayServers(locale: "en" | "zh") {
    const gate = Promise.withResolvers<void>();
    const load = areas.servers[locale];
    const start = vi.spyOn(areas.servers, locale).mockImplementation(async () => {
      await gate.promise;
      return load();
    });
    return { start, release: gate.resolve };
  }

  it("starts both requests on a deep link and lets the shell work while the page waits", async () => {
    const { start, release } = delayServers("en");
    await act(async () => { render(page("/servers/42/services", "serverServices.title")); });
    expect(start).toHaveBeenCalledOnce();
    const save = await screen.findByRole("button", { name: "Save" });
    // The page beside the button is suspended: React drops what it still owes it when a click is not awaited.
    await act(async () => { fireEvent.click(save); });
    expect(screen.getByRole("button")).toHaveTextContent("Close");
    expect(screen.getByRole("status")).toBeInTheDocument();
    expect(screen.queryByText("serverServices.title")).not.toBeInTheDocument();
    expect(entries.browserT("common.requestFailedStatus", "en", { status: 502 })).toBe("Request failed (HTTP 502)");
    expect(entries.browserT("sshTerminalModal.statusConnected", "en")).toBe("Connected");
    await act(async () => { release(); });
    expect(await screen.findByText("Services")).toBeInTheDocument();
    expect(entries.loadedBrowserCatalog("en")).toBeUndefined();
    expect(entries.loadedBrowserCatalog("en", "files")).toBeUndefined();
    expect(start).toHaveBeenCalledOnce();
  });

  it("keeps the current page through a transition, then reuses either area's copy on history traversal", async () => {
    await Promise.all([entries.loadBrowserCatalog("en", "shell"), entries.loadBrowserCatalog("en", "files")]);
    const { start, release } = delayServers("en");
    const files = () => page("/files/sync", "filesPage.title");
    const servers = () => page("/servers", "serversPage.command.title");
    const view = render(files());
    await act(async () => { startTransition(() => view.rerender(servers())); });
    expect(start).toHaveBeenCalledOnce();
    expect(screen.getByText("Files & storage")).toBeVisible();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(screen.queryByText("serversPage.command.title")).not.toBeInTheDocument();
    await act(async () => { release(); });
    expect(await screen.findByText("Run server command")).toBeVisible();
    view.rerender(files());
    expect(screen.getByText("Files & storage")).toBeVisible();
    view.rerender(servers());
    expect(screen.getByText("Run server command")).toBeVisible();
    expect(entries.loadedBrowserCatalog("en")).toBeUndefined();
    expect(start).toHaveBeenCalledOnce();
  });

  it("shares the dashboard with / and skips unknown areas", () => {
    expect(entries.catalogArea("/")).toBe("dashboard");
    expect(entries.catalogArea("/dashboard")).toBe("dashboard");
    expect(entries.catalogArea("/missing-page")).toBeUndefined();
    expect(entries.catalogArea("/constructor")).toBeUndefined();
  });

  it("can word an incoming alert immediately, even outside the alerts page", async () => {
    await entries.loadBrowserCatalog("en", "shell");
    const { localizeNotification } = await import("@/lib/notification/message");
    const alert = localizeNotification({
      title: "", message: "", messageCode: "alertFired",
      messageParams: { server: "web-1", rule: "CPU", metricKey: "alertRulesPage.createForm.metric.cpu_usage", operator: ">", threshold: 80, value: 91 },
    }, (key, vars) => entries.browserT(key, "en", vars));
    expect(alert.title).toBe("Alert: web-1 · CPU usage");
    expect(entries.loadedBrowserCatalog("en")).toBeUndefined();
  });

  it("loads the whole dictionary for an out-of-area lookup outside React", async () => {
    await entries.loadBrowserCatalog("en", "shell");
    expect(entries.browserT("filesPage.title", "en")).toBe(browserTranslations.en["common.loading"]);
    await waitFor(() => expect(entries.loadedBrowserCatalog("en")).toBeDefined());
    expect(entries.browserT("filesPage.title", "en")).toBe("Files & storage");
    expect(entries.loadedBrowserCatalog("zh")).toBeUndefined();
  });

  it("waits for both parts and a navigation that finishes during a language switch", async () => {
    window.history.replaceState(null, "", "/servers");
    const { start, release } = delayServers("zh");
    const { result } = renderHook(() => hooks.useLocale("en"));
    await act(async () => {
      const switching = result.current.setLocale("zh");
      await waitFor(() => expect(entries.loadedBrowserCatalog("zh", "shell")).toBeDefined());
      expect(start).toHaveBeenCalledOnce();
      expect(document.documentElement.dataset.locale).toBe("en");
      expect(document.cookie).not.toContain("vps-locale");
      window.history.replaceState(null, "", "/files/sync");
      release();
      expect(await switching).toBe(true);
    });
    expect(result.current.locale).toBe("zh");
    expect(entries.browserT("filesPage.title", "zh")).toBe(browserTranslations.zh["filesPage.title"]);
    expect(entries.loadedBrowserCatalog("zh")).toBeUndefined();
    expect(document.cookie).toContain("vps-locale=zh");
  });

  it("leaves the previous language in place on a failed area fetch and lets the user retry", async () => {
    window.history.replaceState(null, "", "/servers");
    vi.spyOn(areas.servers, "zh").mockRejectedValueOnce(new Error("offline"));
    const { result } = renderHook(() => hooks.useLocale("en"));
    await act(async () => { expect(await result.current.setLocale("zh")).toBe(false); });
    expect(result.current.locale).toBe("en");
    expect(document.documentElement.dataset.locale).toBe("en");
    expect(document.cookie).not.toContain("vps-locale");
    expect(window.localStorage.getItem("vps-locale")).toBeNull();
    await act(async () => { expect(await result.current.setLocale("zh")).toBe(true); });
    expect(entries.loadedBrowserCatalog("zh", "servers")).toBeDefined();
    expect(result.current.locale).toBe("zh");
  });

  it("restores a saved public language without loading the signed-in layout or any area", async () => {
    window.history.replaceState(null, "", "/status");
    window.localStorage.setItem("vps-locale", "zh");
    const { result } = renderHook(() => hooks.useLocale("en", "public"));
    await waitFor(() => expect(result.current.locale).toBe("zh"));
    expect(entries.loadedBrowserCatalog("zh", "public")).toBeDefined();
    expect(entries.loadedBrowserCatalog("zh", "shell")).toBeUndefined();
    expect(entries.loadedBrowserCatalog("zh", "status")).toBeUndefined();
  });
});
