import { beforeEach, describe, expect, it, vi } from "vitest";

const { rows, findMany } = vi.hoisted(() => {
  const rows: Array<{ key: string; value: string }> = [];
  return { rows, findMany: vi.fn(async () => rows) };
});
vi.mock("@/lib/db", () => ({ prisma: { setting: { findMany } } }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));
vi.mock("./cached-flags", () => ({ primeCachedFlags: vi.fn() }));
vi.mock("./runtime-cache", () => ({ primeRuntimeSettingCache: vi.fn() }));

import { getPlatformDefaults, invalidatePlatformDefaults } from "./platform-defaults";

describe("getPlatformDefaults", () => {
  beforeEach(() => {
    rows.length = 0;
    findMany.mockClear();
    invalidatePlatformDefaults();
  });

  it("falls back to zh/dark and ignores unknown values", async () => {
    rows.push({ key: "platform.defaultLocale", value: "fr" }, { key: "platform.defaultTheme", value: "" });
    expect(await getPlatformDefaults()).toEqual({ locale: "zh", theme: "dark" });
  });

  it("returns the persisted defaults and caches them until invalidated", async () => {
    rows.push({ key: "platform.defaultLocale", value: "en" }, { key: "platform.defaultTheme", value: "light" });
    expect(await getPlatformDefaults()).toEqual({ locale: "en", theme: "light" });
    await getPlatformDefaults();
    expect(findMany).toHaveBeenCalledTimes(1);
    invalidatePlatformDefaults();
    await getPlatformDefaults();
    expect(findMany).toHaveBeenCalledTimes(2);
  });

  it("reads the optional pages again on a committed settings save or import", async () => {
    const { rememberSaved } = await import("./service");
    expect((await getPlatformDefaults()).hiddenPages).toBeUndefined();
    rows.push({ key: "navigation.hiddenPages", value: "/tickets,/settings,/retired" });
    rememberSaved(rows);
    expect((await getPlatformDefaults()).hiddenPages).toEqual(["/tickets"]);
    expect(findMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { key: { in: expect.arrayContaining(["navigation.hiddenPages"]) } },
    }));
  });

  it("shares the startup locale reader and save invalidation across server bundles", async () => {
    const { primeSettingCaches } = await import("./prime");
    await primeSettingCaches();
    rows.push({ key: "platform.defaultLocale", value: "en" });
    vi.resetModules();
    const { getServerLocale } = await import("@/lib/i18n/server-locale-cookie");
    const route = await import("./platform-defaults");
    expect(await getServerLocale()).toBe("en");
    rows.length = 0;
    expect((await route.getPlatformDefaults()).locale).toBe("en");
    route.invalidatePlatformDefaults();
    expect(await getServerLocale()).toBe("zh");
  });

  it("does not cache what a read started before a save found", async () => {
    // Saved en/light while a read still held zh/dark: it cached zh/dark for
    // another 15 s after the save had cleared the cache.
    let finish!: () => void;
    findMany.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve([{ key: "platform.defaultLocale", value: "zh" }, { key: "platform.defaultTheme", value: "dark" }]); }) as never);
    const late = getPlatformDefaults();
    const sameGeneration = getPlatformDefaults();
    expect(findMany).toHaveBeenCalledOnce();
    rows.push({ key: "platform.defaultLocale", value: "en" }, { key: "platform.defaultTheme", value: "light" });
    invalidatePlatformDefaults();
    expect(await getPlatformDefaults()).toEqual({ locale: "en", theme: "light" });
    finish();
    expect(await sameGeneration).toBe(await late);
    expect(await getPlatformDefaults()).toEqual({ locale: "en", theme: "light" });
    expect(findMany).toHaveBeenCalledTimes(2);
  });

  it("survives a database failure", async () => {
    findMany.mockRejectedValueOnce(new Error("down"));
    expect(await getPlatformDefaults()).toEqual({ locale: "zh", theme: "dark" });
  });

  it("reads the saved navigation brand and drops an unsafe logo from a legacy setting", async () => {
    rows.push({ key: "platform.name", value: "  Control  " }, { key: "platform.logo", value: "/customer.svg" });
    expect(await getPlatformDefaults()).toMatchObject({ name: "Control", logo: "/customer.svg" });
    rows[1]!.value = "//elsewhere.test/logo.svg";
    invalidatePlatformDefaults();
    expect(await getPlatformDefaults()).toEqual({ locale: "zh", theme: "dark", name: "Control" });
  });
});
