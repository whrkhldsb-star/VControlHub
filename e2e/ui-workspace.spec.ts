import { randomUUID } from "node:crypto";
import { expect, test as base } from "@playwright/test";
import axe from "axe-core";
import { installDirectSession } from "./helpers/direct-session";

// Browsers and retries share one account. Keep cleanup in fixture teardown so
// Playwright gives it a fresh timeout even if a browser action stalls.
const test = base.extend<{ conversationTitle: string }>({
  conversationTitle: async ({ context }, runFixture) => {
    await installDirectSession(context);
    const csrf = (await context.cookies()).find(({ name }) => name === "csrf_token")!.value;
    const headers = { "X-CSRF-Token": csrf };
    const suffix = randomUUID();
    const created = await context.request.post("/api/ai/providers", { headers, data: {
      name: `UI workspace fixture ${suffix}`, type: "OPENAI_COMPATIBLE", apiKey: "unused-fixture-key",
      baseUrl: "https://example.com/v1", defaultModel: "fixture-model", availableModels: ["fixture-model"], isDefault: false,
    } });
    await expect(created).toBeOK();
    const providerId = (await created.json()).provider.id as string;
    const title = `Workspace conversation with a long resource name for incident review ${suffix}`;
    try {
      const conversation = await context.request.post("/api/ai/conversations", { headers, data: { title, providerId, model: "fixture-model" } });
      await expect(conversation).toBeOK();
      await runFixture(title);
    } finally {
      const removed = await context.request.delete(`/api/ai/providers/${providerId}`, { headers });
      await expect(removed).toBeOK();
    }
  },
});

test("AI conversation controls and drafts remain usable across layouts", async ({ context, browser, baseURL, conversationTitle }, testInfo) => {
  test.setTimeout(240_000);
  const storageState = await context.storageState();
  for (const locale of ["zh", "en"]) for (const theme of ["dark", "light"]) for (const width of [320, 768, 1440]) {
    await test.step(`${locale}/${theme}/${width}`, async () => {
      const routeContext = await browser.newContext({ storageState, baseURL, viewport: { width, height: 900 } });
      try {
        routeContext.setDefaultTimeout(15_000);
        await routeContext.addCookies([
          { name: "vps-locale", value: locale, url: baseURL! }, { name: "vps-theme", value: theme, url: baseURL! },
        ]);
        await routeContext.addInitScript(({ locale, theme }) => {
          localStorage.setItem("vps-locale", locale); localStorage.setItem("vps-theme", theme);
        }, { locale, theme });
        const view = await routeContext.newPage();
        const errors: string[] = [];
        view.on("pageerror", (error) => errors.push(error.message));
        // Exercise the local conversation UI without contacting an AI provider.
        await view.route("**/api/ai/models?**", (route) => route.fulfill({ json: { models: [] } }));
        await view.goto("/ai");
        if (width < 768) await view.getByRole("button", { name: /查看对话|View conversations/ }).click();
        const select = view.getByRole("button", { name: conversationTitle, exact: true });
        await select.press("Enter");
        await expect(view.getByRole("heading", { level: 1, name: conversationTitle })).toBeVisible();
        const input = view.getByRole("textbox", { name: /消息输入|Message input/ });
        await input.fill("Unsaved incident review draft");
        const settingsBtn = view.locator("[data-action-button][aria-label='设置'], [data-action-button][aria-label='Settings']");
        await settingsBtn.click();
        await expect(view.locator("[data-ai-settings-panel]")).toBeVisible();
        await settingsBtn.click();
        await expect(view.locator("[data-ai-settings-panel]")).toBeHidden();
        await expect(input).toHaveValue("Unsaved incident review draft");
        const diag = await input.evaluate((element) => {
          const rect = element.getBoundingClientRect();
          // The composer docks flush ABOVE the fixed bottom nav (z-30, hidden
          // on lg); flush adjacency is correct — only flag if it actually
          // slides UNDER the nav or off any edge. A display:none nav reports
          // rect 0, so ignore non-visible navs.
          const nav = Array.from(document.querySelectorAll<HTMLElement>("nav.fixed.bottom-0"))
            .find((n) => n.getBoundingClientRect().height > 0);
          const navTop = nav ? nav.getBoundingClientRect().top : innerHeight;
          const ok = rect.x >= 0 && rect.right <= innerWidth && rect.y >= 64 && rect.bottom <= Math.min(innerHeight, navTop) + 1;
          return ok ? null : { x: rect.x, right: rect.right, y: rect.y, bottom: rect.bottom, iw: innerWidth, ih: innerHeight, navTop };
        });
        if (diag) console.log("RECT_FAIL " + JSON.stringify(diag));
        expect(diag).toBeNull();
        await view.evaluate(axe.source);
        const violations = await view.evaluate(async () => (await (window as unknown as { axe: typeof axe }).axe.run(document, {
          runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa"] },
        })).violations.map(({ id, nodes }) => ({ id, targets: nodes.map(({ target }) => target) })));
        expect.soft(violations, `${locale}/${theme}/${width}`).toEqual([]);
        expect.soft(errors).toEqual([]);
        await view.screenshot({ path: testInfo.outputPath(`ai-conversation-${locale}-${theme}-${width}.png`) });
      } finally { await routeContext.close(); }
    });
  }
});
