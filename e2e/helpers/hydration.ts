import type { Page } from "@playwright/test";

/** What is done to the server's markup is lost until React has taken it over, so a page counts as open only then. */
async function hydrated(page: Page) {
  await page.waitForFunction(() => {
    const props = (node: Element) => {
      const key = Object.keys(node).find(name => name.startsWith("__reactProps$"));
      return key && (node as unknown as Record<string, { dangerouslySetInnerHTML?: unknown }>)[key];
    };
    // A control in HTML that React only inserted never gets a handler of its own.
    const reacts = (control: Element) => {
      for (let node: Element | null = control; node; node = node.parentElement) {
        const own = props(node);
        if (own) return node === control || Boolean(own.dangerouslySetInnerHTML);
      }
      return false;
    };
    return [...document.querySelectorAll("main button, main input, main select, main a")].every(reacts);
  }, undefined, { timeout: 10_000 }).catch((error: Error) => {
    if (error.name === "TimeoutError") console.warn(`Controls without React after 10 s: ${new URL(page.url()).pathname}`);
  });
}

/** Lets `goto` and `reload` of a page wait until it reacts. */
export function waitForHydration(page: Page) {
  for (const open of ["goto", "reload"] as const) {
    const navigate = page[open].bind(page) as (...args: unknown[]) => ReturnType<Page["goto"]>;
    page[open] = async (...args: unknown[]) => { const response = await navigate(...args); await hydrated(page); return response; };
  }
}
