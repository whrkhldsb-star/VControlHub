import type { FullConfig, Reporter, Suite } from "@playwright/test/reporter";

/**
 * Names each test that passed only on its second try. Such a test has met a race, more often the product's than its own,
 * and the first try's trace shows it. It does not stop the change it happened to run for: `npm run ship` lists it.
 */
export default class SecondTryReporter implements Reporter {
  private root: Suite | null = null;

  printsToStdio() { return false; }

  onBegin(_config: FullConfig, suite: Suite) { this.root = suite; }

  onEnd() {
    for (const test of this.root?.allTests() ?? []) {
      if (test.outcome() === "flaky") console.log(`::warning::Passed only on the second try: ${test.titlePath().filter(Boolean).join(" › ")}`);
    }
  }
}
