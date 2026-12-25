import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { CUSTOMER_PERMISSIONS, PLATFORM_ONLY_PERMISSIONS } from "../identity-templates";
import { PLATFORM_ONLY_PAGES, PLATFORM_PAGE_PERMISSIONS } from "../platform-pages";
import type { Permission } from "../rbac";

type Catalog = {
  pages: { path: string; file: string; navigationPermissions: Permission[] }[];
  apiRoutes: { path: string; file: string; methodPermissionGroups: Record<string, Permission[][]> }[];
};

const source = (file: string) => readFileSync(join(process.cwd(), file), "utf8");
const catalog = JSON.parse(source("src/generated/route-catalog.json")) as Catalog;

/**
 * What only a platform administrator may open is decided in three places: the navigation list, what an
 * identity template may grant, and the check each surface makes itself. A surface offered by one and
 * refused by another shows a customer an entry that always answers 403.
 */
describe("surfaces reserved for platform administrators", () => {
  it("lists in navigation exactly the pages the platform page guard protects", () => {
    const guarded = catalog.pages.filter((page) => source(page.file).includes("requirePlatformAdminPage(")).map((page) => page.path);
    expect(guarded.sort()).toEqual([...PLATFORM_ONLY_PAGES].sort());
  });

  it("admits those pages in navigation by a permission no customer account can hold", () => {
    expect(PLATFORM_PAGE_PERMISSIONS.length).toBeGreaterThan(0);
    for (const permission of PLATFORM_PAGE_PERMISSIONS) expect(PLATFORM_ONLY_PERMISSIONS.has(permission), permission).toBe(true);
  });

  it("lets no identity template grant a permission of the cross-customer AI operations", () => {
    const page = catalog.pages.find((entry) => entry.path === "/ai-ops")!;
    const routes = catalog.apiRoutes.filter((route) => route.path.startsWith("/api/ai/ops/"));
    expect(routes.length).toBeGreaterThan(0);
    const required = new Set([...page.navigationPermissions, ...routes.flatMap((route) => Object.values(route.methodPermissionGroups).flat(2))]);
    expect(required.size).toBeGreaterThan(0);
    for (const permission of required) expect(CUSTOMER_PERMISSIONS, permission).not.toContain(permission);
    // Each of them checks the role again, whatever permission the session carries.
    for (const file of [page.file, ...routes.map((route) => route.file)]) expect(source(file), file).toContain("assertAiOpsPlatformReader(session)");
  });
});
