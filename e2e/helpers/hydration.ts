import type { Page } from "@playwright/test";

/** What is done to the server's markup is lost until React has taken it over, so a page counts as open only then. */
async function hydrated(page: Page) {
	await page.waitForFunction(() => {
		const controls = [...document.querySelectorAll("main button, main input, main select, main a")];
		return controls.length > 0 && controls.every(control => Object.keys(control).some(key => key.startsWith("__reactProps$")));
	}, undefined, { timeout: 10_000 }).catch(() => undefined);
}

/** Lets `goto` and `reload` of a page wait until it reacts. For a whole context: `context.on("page", waitForHydration)`. */
export function waitForHydration(page: Page) {
	for (const open of ["goto", "reload"] as const) {
		const navigate = page[open].bind(page) as (...args: unknown[]) => ReturnType<Page["goto"]>;
		page[open] = async (...args: unknown[]) => { const response = await navigate(...args); await hydrated(page); return response; };
	}
}
