import { describe, expect, it } from "vitest";

import { findNavLocation, mainNavItems, navGroups, navItems, systemNavItems } from "../nav-items";
import { en, zh } from "@/lib/i18n/dictionaries/nav";
import { OPTIONAL_NAV_PAGES } from "@/lib/settings/navigation";

const DISCOVERABLE_FEATURE_ROUTES = [
  "/monitoring",
  "/settings",
  "/cost-summary",
  "/ai-ops",
  "/image-bed",
] as const;

describe("navItems", () => {
  it("exposes the standalone feature pages called out in the README", () => {
    const hrefs = navItems.map((item) => item.href);

    for (const route of DISCOVERABLE_FEATURE_ROUTES) {
      expect(hrefs).toContain(route);
    }
  });
});

describe("navigation catalogue", () => {
  it("offers every optional page in sidebar order with its own name, and keeps the essential pages", () => {
    const essential = new Set([
      "/dashboard", "/notifications", "/servers", "/alert-rules", "/files", "/commands", "/operation-tasks",
      "/requests", "/health", "/monitoring", "/backups", "/settings", "/customers", "/users", "/audit",
    ]);
    expect([...OPTIONAL_NAV_PAGES]).toEqual(navItems.filter(({ href }) => !essential.has(href)).map(({ href, labelKey }) => [href, labelKey]));
  });

  it("lists every page exactly once", () => {
    const hrefs = navItems.map((item) => item.href);
    expect(new Set(hrefs).size).toBe(hrefs.length);
    expect(hrefs).toHaveLength(39);
  });

  it("files the Hub's own upkeep apart from the organization, and tickets with their integration", () => {
    const pagesByGroup = Object.fromEntries(navGroups.map((group) => [group.id, group.items.map((item) => item.href)]));
    expect(pagesByGroup).toEqual({
      overview: ["/dashboard", "/notifications", "/announcements"],
      servers: ["/servers", "/vps-status", "/traffic", "/alert-rules", "/cost-summary"],
      files: ["/files", "/downloads", "/shares", "/media", "/image-bed"],
      apps: ["/quick-services", "/docker", "/deployments"],
      automation: ["/commands", "/operation-tasks", "/requests", "/templates", "/snippets", "/scheduled-tasks", "/playbooks"],
      ai: ["/ai", "/ai-ops", "/knowledge"],
      tickets: ["/tickets", "/itsm"],
      platform: ["/health", "/monitoring", "/backups", "/status", "/public-status"],
      organization: ["/settings", "/customers", "/users", "/audit", "/api-tokens", "/api-docs"],
    });
  });

  it("names every group in both languages", () => {
    expect(navGroups.map((group) => zh[group.labelKey])).toEqual([
      "总览", "服务器与监控", "文件与传输", "应用", "自动化与审批", "AI 与知识", "工单与集成", "平台运维", "组织与系统",
    ]);
    expect(navGroups.map((group) => en[group.labelKey])).toEqual([
      "Overview", "Servers & monitoring", "Files & transfer", "Apps", "Automation & approvals", "AI & knowledge",
      "Tickets & integrations", "Platform operations", "Organization & system",
    ]);
    for (const group of navGroups) expect(group.fallbackLabel, group.id).toBe(en[group.labelKey]);
  });

  it("keeps groups short enough to scan", () => {
    // Automation holds the 7 daily automation tools with /commands first as the primary action.
    for (const group of navGroups) expect(group.items.length).toBeLessThanOrEqual(7);
    const automation = navGroups.find((group) => group.id === "automation");
    expect(automation?.items[0]?.href).toBe("/commands");
  });

  it("keeps platform upkeep out of the daily groups", () => {
    const daily = mainNavItems.map((item) => item.href);
    const upkeep = systemNavItems.map((item) => item.href);
    for (const href of ["/settings", "/users", "/health", "/monitoring", "/backups", "/audit"]) {
      expect(daily).not.toContain(href);
      expect(upkeep).toContain(href);
    }
    expect(daily).toContain("/itsm");
    expect([...mainNavItems, ...systemNavItems]).toEqual(navItems);
  });

  it("tells the breadcrumb which group a page sits in", () => {
    expect(findNavLocation("/backups")?.group.id).toBe("platform");
    expect(findNavLocation("/itsm")?.group.id).toBe("tickets");
    expect(findNavLocation("/settings")?.group.id).toBe("organization");
    expect(findNavLocation("/knowledge")?.group.id).toBe("ai");
    expect(findNavLocation("/files/search")?.item.href).toBe("/files");
    expect(findNavLocation("/ai-ops")?.item.href).toBe("/ai-ops");
    expect(findNavLocation("/")?.item.href).toBe("/dashboard");
  });
});

describe("feature catalogue descriptions", () => {
  it("describes every page in one sentence in both languages", () => {
    for (const item of navItems) {
      expect(item.descKey, item.href).toMatch(/^nav\.desc\./);
      expect(zh[item.descKey], `${item.href} zh`).toBeTruthy();
      expect(en[item.descKey], `${item.href} en`).toBeTruthy();
    }
  });

  it("draws the status board and its settings with different glyphs", () => {
    const glyph = (href: string) => {
      const icon = navItems.find((item) => item.href === href)?.icon as { type?: unknown } | undefined;
      return icon?.type;
    };
    expect(glyph("/public-status")).not.toBe(glyph("/vps-status"));
    expect(glyph("/public-status")).not.toBe(glyph("/status"));
    expect(glyph("/commands")).not.toBe(glyph("/templates"));
  });
});
