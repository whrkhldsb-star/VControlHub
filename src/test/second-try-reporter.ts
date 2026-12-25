import type { Reporter, TestModule } from "vitest/node";

/** Names each test that failed and then passed. The run goes on; `npm run ship` lists them, because each is a race to find. */
export default class SecondTryReporter implements Reporter {
  onTestRunEnd(modules: ReadonlyArray<TestModule>) {
    for (const testModule of modules) for (const test of testModule.children.allTests()) {
      if (test.diagnostic()?.flaky) {
        console.log(`::warning file=${testModule.relativeModuleId}::Passed only on the second try: ${testModule.relativeModuleId} › ${test.fullName}`);
      }
    }
  }
}
