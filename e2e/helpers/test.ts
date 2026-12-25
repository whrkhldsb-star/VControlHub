import { createHash } from "node:crypto";
import { test as base, type Browser, type TestInfo } from "@playwright/test";
import { waitForHydration } from "./hydration";

export { expect } from "@playwright/test";

/** An address out of 10.0.0.0/8 for each try of each test. */
function clientAddress({ testId, repeatEachIndex, retry }: TestInfo) {
  const [a, b, c] = createHash("sha256").update(`${testId} ${repeatEachIndex} ${retry}`).digest();
  return `10.${a}.${b}.${c}`;
}

/** Playwright's `test`, whose pages (its own and those of `browser.newContext`) count as open only once they react. */
export const test = base.extend<object, { browser: Browser }>({
  // The server counts requests and sign-ins per client, and each test is one, as a person is. Behind one address they
  // shared one allowance: a test that came after a busy one was refused, and so was the second try of one that signs in.
  extraHTTPHeaders: async ({ extraHTTPHeaders }, provide, testInfo) => {
    await provide({ ...extraHTTPHeaders, "x-forwarded-for": clientAddress(testInfo) });
  },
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
