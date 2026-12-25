import { act, startTransition } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { I18nProvider } from "../provider";
import { useI18n } from "../use-locale";

/**
 * The provider suspends on the browser catalog while its JSON chunk loads. When the chunk is already in the
 * browser, the import settles within a microtask and React replays the suspended provider, reusing the hooks
 * of the first pass. On that replay the catalog was there, so the provider skipped `use()`; the hook after it
 * then had nothing to update on the very first mount and React threw error #467 ("Update hook called on
 * initial render") during hydration, recovering only by rendering the whole root again synchronously.
 */
const catalogGate = vi.hoisted(() => ({
  loaded: false,
  mode: "microtask" as "microtask" | "manual",
  release: undefined as (() => void) | undefined,
  pending: undefined as Promise<unknown> | undefined,
}));

vi.mock("../browser-translations", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../browser-translations")>();
  type Locale = Parameters<typeof actual.loadBrowserCatalog>[0];
  return {
    ...actual,
    catalogArea: () => undefined,
    loadedBrowserCatalog: (locale: Locale, part?: string) => part === "shell" && catalogGate.loaded ? actual.loadedBrowserCatalog(locale) : undefined,
    // One cached promise per load, like the real loader, which records the catalog before it settles.
    loadBrowserCatalog: (locale: Locale) => catalogGate.pending ??= catalogGate.mode === "microtask"
      ? Promise.resolve().then(() => {
        catalogGate.loaded = true;
        return actual.loadedBrowserCatalog(locale);
      })
      : new Promise((resolve) => {
        catalogGate.release = () => {
          catalogGate.loaded = true;
          resolve(actual.loadedBrowserCatalog(locale));
        };
      }),
  };
});

function Probe() {
  const { t, locale } = useI18n();
  return <p data-locale={locale}>{t("common.save")}</p>;
}

describe("I18nProvider while the browser catalog is still loading", () => {
  let root: Root | undefined;
  let errors: unknown[] = [];
  const actEnvironment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previousActEnvironment = actEnvironment.IS_REACT_ACT_ENVIRONMENT;

  beforeAll(() => { actEnvironment.IS_REACT_ACT_ENVIRONMENT = true; });
  afterAll(() => { actEnvironment.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment; });

  afterEach(() => {
    act(() => root?.unmount());
    root = undefined;
    errors = [];
    vi.restoreAllMocks();
    Object.assign(catalogGate, { loaded: false, mode: "microtask", release: undefined, pending: undefined });
  });

  function mount(container: HTMLElement) {
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args); });
    root = createRoot(container, {
      onUncaughtError: (error) => errors.push(error),
      onCaughtError: (error) => errors.push(error),
      onRecoverableError: (error) => errors.push(error),
    });
    return root;
  }

  it("replays the provider when the catalog settles in a microtask without a hook-order error", async () => {
    const container = document.createElement("div");
    // The app router hydrates in a transition, where a promise that settles at once is replayed.
    await act(async () => {
      startTransition(() => mount(container).render(<I18nProvider initialLocale="en"><Probe /></I18nProvider>));
    });
    expect(catalogGate.pending).toBeDefined();
    expect(errors).toEqual([]);
    expect(container.querySelector("p")?.dataset.locale).toBe("en");
    expect(container.textContent).toBe("Save");
  });

  it("waits for a catalog that arrives later and then renders it", async () => {
    catalogGate.mode = "manual";
    const container = document.createElement("div");
    await act(async () => {
      startTransition(() => mount(container).render(<I18nProvider initialLocale="en"><Probe /></I18nProvider>));
    });
    expect(container.textContent).toBe("");

    await act(async () => { catalogGate.release!(); });
    expect(errors).toEqual([]);
    expect(container.textContent).toBe("Save");
  });

  it("renders at once when the catalog is already loaded", () => {
    catalogGate.loaded = true;
    const container = document.createElement("div");
    act(() => mount(container).render(<I18nProvider initialLocale="zh"><Probe /></I18nProvider>));
    expect(catalogGate.pending).toBeUndefined();
    expect(errors).toEqual([]);
    expect(container.textContent).toBe("保存");
  });
});
