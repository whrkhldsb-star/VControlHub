import { defineConfig, devices } from "@playwright/test";

const devURL = "http://127.0.0.1:3000";
const baseURL = process.env.PLAYWRIGHT_BASE_URL ?? devURL;
const startDevServer = !/^(?:1|true|yes|on)$/i.test(process.env.PLAYWRIGHT_SKIP_WEB_SERVER?.trim() ?? "")
	&& [devURL, "http://localhost:3000"].includes(new URL(baseURL).origin);
const view = process.env.E2E_VIEW;
const enableCrossBrowser = process.env.PLAYWRIGHT_CROSS_BROWSER === "1" || process.env.CI === "true";

export default defineConfig({
	testDir: "./e2e",
	globalSetup: "./e2e/global-setup.ts",
	timeout: 30_000,
	expect: { timeout: 5_000 },
	fullyParallel: true,
	retries: process.env.CI ? 2 : 0,
	// The second try is there for its trace. A test that needs it has met a race, more often the product's than its own.
	failOnFlakyTests: Boolean(process.env.CI),
	reporter: process.env.CI ? "github" : "list",
	outputDir: process.env.PLAYWRIGHT_OUTPUT_DIR ?? ".playwright-output/test-results",
	use: {
		baseURL,
		trace: "retain-on-failure",
	},
	projects: [
		{
			name: "chromium",
			use: {
				...devices["Desktop Chrome"],
				...(process.env.PLAYWRIGHT_CHANNEL ? { channel: process.env.PLAYWRIGHT_CHANNEL } : {}),
				...(view === "phone" ? { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }
					: view === "desktop" ? { viewport: { width: 1440, height: 900 } } : {}),
			},
		},
		...(enableCrossBrowser
			? [
					{
						name: "firefox",
						use: { ...devices["Desktop Firefox"] },
					},
					{
						name: "webkit",
						use: { ...devices["Desktop Safari"] },
					},
				]
			: []),
	],
	webServer: !startDevServer
		? undefined
		: {
				command: "npm run dev -- --hostname 127.0.0.1 --port 3000",
				url: baseURL,
				reuseExistingServer: !process.env.CI,
				timeout: 120_000,
			},
});
