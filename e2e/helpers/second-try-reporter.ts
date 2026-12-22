import type { FullConfig, FullResult, Reporter, Suite, TestCase } from "@playwright/test/reporter";

/** The browser process went down. No page can do that, and the next try starts a new one. */
const BROWSER_CRASH = /browser has been closed[\s\S]*Received signal \d+/;

function crashedFirst(test: TestCase): boolean {
	return test.results.filter((result) => result.status !== "passed")
		.every((result) => result.errors.some((error) => BROWSER_CRASH.test(error.message ?? "")));
}

/**
 * Fails a run in which a test passed only on its second try. That try is there for its trace: such a test has met a
 * race, more often the product's than its own. A crash of the browser itself is named, but does not count.
 */
export default class SecondTryReporter implements Reporter {
	private root: Suite | null = null;

	printsToStdio() { return false; }

	onBegin(_config: FullConfig, suite: Suite) { this.root = suite; }

	async onEnd(result: FullResult) {
		let raced = false;
		for (const test of this.root?.allTests() ?? []) {
			if (test.outcome() !== "flaky") continue;
			const crash = crashedFirst(test);
			raced ||= !crash;
			const name = test.titlePath().filter(Boolean).join(" › ");
			console.log(crash ? `::warning::The browser crashed on the first try of ${name}` : `::error::Passed only on the second try: ${name}`);
		}
		return raced ? { status: "failed" as const } : { status: result.status };
	}
}
