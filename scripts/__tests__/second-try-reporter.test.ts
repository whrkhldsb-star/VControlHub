import type { FullConfig, FullResult, Suite } from "@playwright/test/reporter";
import { afterEach, describe, expect, it, vi } from "vitest";

import SecondTryReporter from "../../e2e/helpers/second-try-reporter";

const passed = { status: "passed", errors: [] };
const failed = (message: string) => ({ status: "failed", errors: [{ message }] });
const CRASH = "browser.newContext: Target page, context or browser has been closed\nBrowser logs:\n[pid=7847][err] Received signal 11 SEGV_MAPERR 0000000001b0";

async function run(tests: Array<{ outcome: string; results: object[] }>, status = "passed") {
	const printed = vi.spyOn(console, "log").mockImplementation(() => undefined);
	const reporter = new SecondTryReporter();
	reporter.onBegin({} as FullConfig, { allTests: () => tests.map((test) => ({ ...test, outcome: () => test.outcome, titlePath: () => ["", "chromium", "tickets", "files one"] })) } as unknown as Suite);
	const end = await reporter.onEnd({ status } as FullResult);
	return { status: end.status, printed: printed.mock.calls.flat() };
}

describe("a browser test that passes on its second try", () => {
	afterEach(() => { vi.restoreAllMocks(); });

	it("fails the run and is named", async () => {
		expect(await run([{ outcome: "flaky", results: [failed("expect(locator).toBeVisible() failed"), passed] }]))
			.toEqual({ status: "failed", printed: ["::error::Passed only on the second try: chromium › tickets › files one"] });
	});

	it("does not fail it when the browser itself had crashed", async () => {
		expect(await run([{ outcome: "flaky", results: [failed(CRASH), passed] }]))
			.toEqual({ status: "passed", printed: ["::warning::The browser crashed on the first try of chromium › tickets › files one"] });
	});

	it("counts a page that crashed, and a context the test closed too early", async () => {
		for (const message of ["page.click: Target crashed", "page.click: Target page, context or browser has been closed"]) {
			expect((await run([{ outcome: "flaky", results: [failed(message), passed] }])).status).toBe("failed");
		}
	});

	it("leaves every other run as it ended", async () => {
		expect(await run([{ outcome: "expected", results: [passed] }])).toEqual({ status: "passed", printed: [] });
		expect((await run([{ outcome: "unexpected", results: [failed("x"), failed("x")] }], "failed")).status).toBe("failed");
	});
});
