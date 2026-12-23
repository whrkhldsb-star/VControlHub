import type { Request } from "@playwright/test";
import { Client } from "pg";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { installDirectSession } from "./helpers/direct-session";
import { isolatedConnectionString } from "./helpers/isolated-account";
import { expect, test } from "./helpers/test";

const nodeRequire = createRequire(`${process.cwd()}/package.json`);
const fixturePrefix = `e2e-ui-upgrade-${randomUUID()}-`;

// These visual fixtures intercept diagnostics. Keep service workers out of the
// interception path; server-inventory/authenticated-flow cover normal PWA use.
test.use({ serviceWorkers: "block" });

async function fixtures(create: boolean) {
  const client = new Client({ connectionString: isolatedConnectionString() });
  await client.connect();
  try {
    if (!create) await client.query('DELETE FROM servers WHERE id = ANY($1::text[])', [Array.from({ length: 25 }, (_, i) => fixturePrefix + (i + 1))]);
    // In the customer the signed-in account works in: a selected customer shows only its own servers.
    if (create) await client.query(`INSERT INTO servers (id, name, host, port, username, password, tags, enabled, "connectionType", "managementMode", "teamId", "createdAt", "updatedAt")
      SELECT $1 || n, 'UI sample ' || lpad(n::text, 2, '0'), '192.0.2.' || n, 22, 'root', 'e2e-unused', ARRAY[$1, CASE WHEN n = 25 THEN $1 || 'unique' ELSE 'standard' END],
      n % 2 = 0, 'PASSWORD', 'DIRECT', (SELECT "currentTeamId" FROM "User" WHERE username = $2), NOW(), NOW() FROM generate_series(1,25) n`,
      [fixturePrefix, process.env.E2E_DIRECT_USER ?? process.env.E2E_USER ?? "vcontrolhub_e2e"]);
  } finally { await client.end(); }
}

test.beforeAll(async () => { await fixtures(true); });
test.afterAll(async () => { await fixtures(false); });
test.beforeEach(async ({ context, page }) => {
  await context.addInitScript(() => Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: undefined }));
  await installDirectSession(context);
  // Visual fixtures use deterministic metrics; real diagnostics remain covered
  // by remaining-user-workflows.spec.ts and the request-lifecycle unit tests.
  await page.route("**/api/servers/monitor?**", (route) => route.fulfill({ json: {
    cpu: { usagePercent: 12 }, memory: { usagePercent: 40 }, disk: [{ mount: "/", usagePercent: 32 }],
  } }));
});

test("inventory filters span all pages and keyboard tabs have named panels", async ({ page }) => {
  await page.goto("/servers");
  const search = page.getByRole("searchbox", { name: /搜索名称|Search name/ });
  await search.fill(fixturePrefix);
  await search.press("Enter");
  await expect(page).toHaveURL(new RegExp(`query=${fixturePrefix}`));
  await expect(page.locator("[data-server-card]")).toHaveCount(12);
  await page.getByRole("button", { name: /下一页|^Next$/ }).click();
  await expect(page.getByRole("spinbutton", { name: /页码|Page number/ })).toHaveValue("2");
  await search.fill(`${fixturePrefix}unique`);
  await search.press("Enter");
  await expect(page).toHaveURL(new RegExp(`query=${fixturePrefix}unique`));
  await expect(page.locator("[data-server-card]")).toHaveCount(1);
  await expect(page.getByRole("heading", { name: "UI sample 25" })).toBeVisible();
  // Number 25 is disabled: no state of an enabled server lists it.
  await page.getByRole("combobox", { name: /服务器状态|Server status/ }).selectOption("offline");
  await expect(page.locator("[data-server-card]")).toHaveCount(0);
  await page.getByRole("button", { name: /清除筛选|Clear filters/ }).click();
  await expect(page.locator("[data-server-card]")).toHaveCount(12);
  const tabs = page.getByRole("tablist", { name: /服务器快捷操作|Server quick actions/i }).getByRole("tab");
  await tabs.first().focus();
  await page.keyboard.press("ArrowRight");
  await expect(tabs.nth(1)).toBeFocused();
  await expect(page.getByRole("tabpanel")).toHaveAccessibleName(/命令下发|command/i);
});

test("settings bookmarks, drafts and mobile category navigation remain consistent", async ({ page }) => {
  await page.goto("/settings#platform");
  const name = page.getByLabel(/平台名称|Platform name/);
  await expect(name).toBeVisible();
  await name.fill("UI unsaved draft");
  // The draft survives a visit to another tab; the platform name lives under "Platform & appearance".
  await page.getByRole("tab", { name: /个人偏好|Personal/ }).click();
  await expect(name).toBeHidden();
  await page.getByRole("tab", { name: /平台与外观|Platform & appearance/ }).click();
  await expect(name).toHaveValue("UI unsaved draft");
  // Between a phone and a desktop the section list of the tab is a select; config export/import is its last section.
  await page.setViewportSize({ width: 768, height: 1024 });
  const sections = page.getByRole("combobox", { name: /分类|categor/i });
  await sections.selectOption("system-config");
  await expect(page).toHaveURL(/#system-config$/);
  await expect(page.locator("#system-config")).toBeInViewport();
  // A phone has the sections one after another, and one button that lists the tabs its strip cannot show at once.
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(sections).toBeHidden();
  await page.getByRole("button", { name: /^(?:全部栏目|All sections)$/ }).click();
  await page.getByRole("menuitemradio", { name: /个人偏好|Personal/ }).click();
  await expect(page.getByRole("tab", { name: /个人偏好|Personal/ })).toHaveAttribute("aria-selected", "true");
});

for (const locale of ["zh", "en"]) for (const theme of ["dark", "light"]) for (const width of [320, 768, 1440]) {
  test(`representative pages ${locale} ${theme} ${width}px`, async ({ browser, context }, testInfo) => {
    test.setTimeout(120_000);
    await context.addCookies([{ name: "vps-locale", value: locale, url: process.env.PLAYWRIGHT_BASE_URL ?? "http://127.0.0.1:3000" }]);
    const storageState = await context.storageState();
    const errors: string[] = [];
    for (const route of ["servers", "files", "settings", "monitoring"]) {
      const routeContext = await browser.newContext({ storageState, serviceWorkers: "block", baseURL: testInfo.project.use.baseURL, viewport: { width, height: 900 }, reducedMotion: "reduce" });
      await routeContext.addInitScript(({ locale, theme }) => {
        Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: undefined });
        localStorage.setItem("vps-locale", locale);
        localStorage.setItem("vps-theme", theme);
      }, { locale, theme });
      const page = await routeContext.newPage();
      page.on("pageerror", (error) => errors.push(`${route}: ${error.message}`));
      const pending = new Set<Request>();
      let changedAt = Date.now();
      page.on("request", (request) => { if (request.resourceType() !== "eventsource") { pending.add(request); changedAt = Date.now(); } });
      const finished = (request: Request) => { if (pending.delete(request)) changedAt = Date.now(); };
      page.on("requestfinished", finished);
      page.on("requestfailed", finished);
      await page.route("**/api/servers/monitor?**", (request) => request.fulfill({ json: {
        cpu: { usagePercent: 12 }, memory: { usagePercent: 40 }, disk: [{ mount: "/", usagePercent: 32 }],
      } }));
      try {
      await page.goto(`/${route}`);
      await page.evaluate(() => document.fonts.ready);
      if (route === "servers") {
        const search = page.getByRole("searchbox", { name: /搜索名称|Search name/ });
        await search.fill(fixturePrefix);
        await search.press("Enter");
        await expect(page).toHaveURL(new RegExp(`query=${fixturePrefix}`));
        await expect(page.locator("[data-server-card]")).toHaveCount(12);
      } else if (route === "settings") {
        // The densest of the system tabs: runtime parameters with their risk marks.
        await page.getByRole("tab", { name: /运维与执行|Operations/ }).click();
        await expect(page.getByRole("tab", { name: /运维与执行|Operations/ })).toHaveAttribute("aria-selected", "true");
      } else if (route === "monitoring") {
        await expect(page.getByRole("button", { name: /^刷新$|^Refresh$/ })).toBeEnabled();
      } else {
        await expect(page.locator("[data-file-browser]")).toBeVisible();
      }
      await expect.poll(() => pending.size === 0 && Date.now() - changedAt >= 500, { timeout: 30_000 }).toBe(true);
      await page.evaluate((theme) => document.documentElement.classList.toggle("light", theme === "light"), theme);
      // Reduced motion collapses color transitions, but keep an explicit settle
      // so axe never samples a mid-transition frame after the theme toggle.
      await page.waitForTimeout(250);
      await page.addScriptTag({ path: nodeRequire.resolve("axe-core/axe.min.js") });
      const violations = await page.evaluate(async () => {
        const axe = (window as unknown as { axe: typeof import("axe-core") }).axe;
        const result = await axe.run(document, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa"] } });
        return result.violations.map((violation) => ({ id: violation.id, nodes: violation.nodes.map((node) => node.target) }));
      });
      expect.soft(violations, `${route} accessibility`).toEqual([]);
      expect.soft(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `${route} overflow`).toBeLessThanOrEqual(1);
      await page.screenshot({ path: testInfo.outputPath(`${route}-${locale}-${theme}-${width}.png`) });
      if (route === "servers" && width === 320) {
        await page.locator("[data-toolbar]").evaluate((element) => window.scrollTo(0, element.getBoundingClientRect().top + scrollY - 80));
        await page.screenshot({ path: testInfo.outputPath(`${route}-toolbar-${locale}-${theme}-${width}.png`) });
      }
      } finally { await routeContext.close(); }
    }
    expect(errors).toEqual([]);
  });
}
