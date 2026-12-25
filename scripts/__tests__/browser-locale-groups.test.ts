import { expect, it } from "vitest";
import { browserLocaleGroups } from "../browser-locale-groups";

it("follows client imports from layouts and nested pages, including lazy panels and re-exported helpers", () => {
  const files = new Map([
    ["src/app/layout.tsx", 'import "./sidebar";'],
    ["src/app/sidebar.tsx", '"use client"; import("@/components/search"); t("nav.home");'],
    ["src/components/search.tsx", 'const title = "search.title";'],
    ["src/app/page.tsx", 'import "./home";'],
    ["src/app/home.tsx", '"use client"; t("home.heading");'],
    ["src/app/dashboard/page.tsx", '"use client"; t("stats.count");'],
    ["src/app/files/page.tsx", 'import "./shared"; import "./view"; t("server.heading");'],
    ["src/app/files/view.tsx", `"use client";
      import type { Data } from "./server";
      import { label } from "./labels";
      import("./dialog");
      t("nav.home");`],
    ["src/app/files/labels/index.ts", 'export { label } from "../shared";'],
    ["src/app/files/shared.ts", 'export const label = "files.title";'],
    ["src/app/files/dialog.tsx", 'import "./view"; t(`dialog.${action}`);'],
    ["src/app/files/[id]/page.tsx", '"use client"; const map = { labelKey: "detail.name" };'],
    ["src/app/files/server.ts", 'export const label = "server.type";'],
    ["src/app/files/unused.tsx", '"use client"; t("other.title");'],
    ["src/app/simple/page.tsx", '"use client"; t("search.title");'],
  ]);
  const known = new Set(["nav", "search", "home", "stats", "server", "files", "dialog", "detail", "other"]);
  const parts = browserLocaleGroups(new Set(files.keys()), path => files.get(path)!, known);
  expect(parts).toEqual(new Map([
    ["shell", new Set(["nav", "search"])],
    ["dashboard", new Set(["home", "stats"])],
    ["files", new Set(["files", "dialog", "detail"])],
  ]));
});

it("includes the labels of notification parameters in the shell without pulling in the sender's other copy", () => {
  const files = new Map([
    ["src/lib/alerts/send.ts", `import { createNotification } from "@/lib/notification/service";
      const metricKey = \`metrics.\${metric}\`;
      createNotification({ params: { metricKey, errorKey: "problem.detail" } });
      t("other.serverText");`],
    ["src/lib/unrelated.ts", 'const nameKey = "other.label";'],
  ]);
  const known = new Set(["metrics", "problem", "other"]);
  const parts = browserLocaleGroups(new Set(files.keys()), path => files.get(path)!, known);
  expect(parts.get("shell")).toEqual(new Set(["metrics", "problem"]));
});
