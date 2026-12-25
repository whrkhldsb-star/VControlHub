import type { Page, Response } from "@playwright/test";

import { installDirectSession } from "./helpers/direct-session";
import { loginWithCredentials } from "./helpers/login";
import { expect, test } from "./helpers/test";

/**
 * Authenticated golden-path smoke.
 *
 * Covers: login/session → servers → files → settings → dashboard chrome.
 * Prefer direct session minting when E2E_DIRECT_SESSION=1 (CI) so we do not
 * depend on seed admin still being in PENDING_PASSWORD_RESET / form login.
 * Form login remains as a local fallback.
 */
const TEST_USER = process.env.E2E_USER ?? "admin";
const TEST_PASS = process.env.E2E_PASS ?? "admin123";

async function login(page: import("@playwright/test").Page) {
  await loginWithCredentials(page, TEST_USER, TEST_PASS);
}

async function ensureAuthenticated(
  page: import("@playwright/test").Page,
  context: import("@playwright/test").BrowserContext,
) {
  if (process.env.E2E_DIRECT_SESSION === "1") {
    await installDirectSession(context);
    const [analytics, preferences] = await Promise.all([
      page.waitForResponse("**/api/dashboard/analytics?*", { timeout: 20_000 }),
      page.waitForResponse("**/api/preferences", { timeout: 20_000 }),
      page.goto("/"),
    ]);
    expect(analytics.ok()).toBe(true);
    expect(preferences.ok()).toBe(true);
    await page.evaluate(async () => {
      if ("serviceWorker" in navigator) await navigator.serviceWorker.ready;
    });
    return;
  }
  await login(page);
}

async function navigateThroughApp(page: Page, href: string) {
  const groupByRoute: Record<string, RegExp> = {
    "/dashboard": /^(总览|Overview)$/i,
    "/servers": /^(服务器与监控|Servers & monitoring)$/i,
    "/files": /文件与传输|Files(?: & transfer)?/i,
    "/settings": /^(组织与系统|Organization & system)$/i,
  };
  const link = page.locator(`a[href="${href}"]:visible`).first();
  if (await link.count() === 0) {
    const groupName = groupByRoute[href];
    if (!groupName) throw new Error(`No navigation group configured for ${href}`);
    await page.getByRole("button", { name: groupName }).filter({ visible: true }).first().click();
  }
  await Promise.all([
    page.waitForURL((url) => url.pathname === href),
    link.click(),
  ]);
  await page.waitForLoadState("networkidle");
}

function observeRuntimeFailures(page: Page) {
  const failures: string[] = [];
  page.on("pageerror", (error) => failures.push(`pageerror ${page.url()}: ${error.message}`));
  page.on("console", (message) => {
    // WebKit does not know the `interactive-widget` viewport key (layout.tsx asks Android to
    // shrink the page for the keyboard) and reports it as a console error; a browser notice, not a fault.
    if (message.type() === "error" && !/favicon|ResizeObserver|Viewport argument key "interactive-widget" not recognized/i.test(message.text())) {
      failures.push(`console ${page.url()}: ${message.text()}`);
    }
  });
  page.on("response", (response: Response) => {
    if (response.status() >= 500) failures.push(`${response.status()} ${response.url()}`);
  });
  return failures;
}

test.describe("authenticated golden path", () => {
  test("login, navigation and settings remain usable", async ({ page, context }) => {
    test.setTimeout(90_000);
    const runtimeFailures = observeRuntimeFailures(page);
    await ensureAuthenticated(page, context);
    await expect(page.locator("body")).toBeVisible();

    // A WebSocket count can arrive before polling starts. Opening the bell always fetches the list.
    const notifications = /^(通知|Notifications)$/;
    const [list] = await Promise.all([
      page.waitForResponse(/\/api\/notifications\?unreadFirst=1$/, { timeout: 15_000 }),
      page.getByRole("button", { name: notifications }).click(),
    ]);
    expect(list.ok()).toBe(true);
    const panel = page.getByRole("dialog", { name: notifications });
    await panel.getByRole("button", { name: /^(关闭|Close)$/ }).click();
    await expect(panel).toBeHidden();

    await navigateThroughApp(page, "/servers");
    await expect(page).toHaveURL(/\/servers$/);
    await expect(page.locator("body")).not.toBeEmpty();

    await navigateThroughApp(page, "/files");
    await expect(page).toHaveURL(/\/files/);
    await expect(page.locator("body")).not.toBeEmpty();

    await navigateThroughApp(page, "/settings");
    await expect(page).toHaveURL(/\/settings$/);
    await expect(page.locator("body")).not.toBeEmpty();
    // Personal preferences auto-save; verify the interactive settings UI
    // instead of assuming a manual save button exists.
    await expect(page.getByRole("heading", { name: /默认页面|Default page/i })).toBeVisible();
    await expect(page.getByRole("switch").first()).toBeVisible();

    await navigateThroughApp(page, "/dashboard");
    // The authenticated chrome should expose primary navigation links.
    await expect(page.getByRole("link", { name: /设置|Settings/i }).first()).toBeVisible();
    expect(runtimeFailures).toEqual([]);
  });

  test("an unconfirmed sign-out can be retried from the account menu", async ({ page, context }) => {
    test.setTimeout(90_000);
    await ensureAuthenticated(page, context);
    await page.getByRole("button", { name: /Account & preferences|账户与偏好/i }).first().click();
    const signOut = page.getByRole("button", { name: /^(Sign out|退出登录)$/i });
    await context.setOffline(true);
    try {
      await signOut.click();
      await expect(page.getByRole("alert").filter({ hasText: /Sign-out could not be confirmed|未能确认退出登录/ })).toBeVisible();
      await expect(signOut).toBeEnabled();
    } finally {
      await context.setOffline(false);
    }
    await signOut.click();
    await expect(page).toHaveURL(/\/login(?:[?#]|$)/);
    expect((await context.cookies()).some(({ name }) => name === "csrf_token")).toBe(false);
  });
});
