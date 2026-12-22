import { test as base, type Browser } from "@playwright/test";
import { waitForHydration } from "./hydration";

export { expect } from "@playwright/test";

/** Playwright's `test`, whose pages (its own and those of `browser.newContext`) count as open only once they react. */
export const test = base.extend<object, { browser: Browser }>({
	browser: [async ({ browser }, use) => {
		const newContext = browser.newContext.bind(browser);
		browser.newContext = async options => {
			const context = await newContext(options);
			context.on("page", waitForHydration);
			return context;
		};
		await use(browser);
		browser.newContext = newContext;
	}, { scope: "worker" }],
});
