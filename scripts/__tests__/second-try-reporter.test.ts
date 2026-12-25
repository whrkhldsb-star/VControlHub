import type { FullConfig, Suite } from "@playwright/test/reporter";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TestModule } from "vitest/node";

import BrowserReporter from "../../e2e/helpers/second-try-reporter";
import UnitReporter from "../../src/test/second-try-reporter";

function printed(report: () => void) {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  report();
  return log.mock.calls.flat();
}

/** `npm run ship` finds these lines by their first words. */
describe("a test that passes only on its second try", () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it("is named by the browser suites, and a test that passed at once or failed is not", () => {
    const tests = ["flaky", "expected", "unexpected"].map((outcome) => ({ outcome: () => outcome, titlePath: () => ["", "chromium", "tickets", outcome] }));
    const reporter = new BrowserReporter();
    reporter.onBegin({} as FullConfig, { allTests: () => tests } as unknown as Suite);
    expect(printed(() => reporter.onEnd())).toEqual(["::warning::Passed only on the second try: chromium › tickets › flaky"]);
  });

  it("is named by the unit suites with its file", () => {
    const test = (fullName: string, flaky: boolean) => ({ fullName, diagnostic: () => ({ flaky }) });
    const testModule = { relativeModuleId: "src/lib/a.test.ts", children: { allTests: () => [test("counts", true), test("adds", false)] } } as unknown as TestModule;
    expect(printed(() => new UnitReporter().onTestRunEnd([testModule])))
      .toEqual(["::warning file=src/lib/a.test.ts::Passed only on the second try: src/lib/a.test.ts › counts"]);
  });
});
