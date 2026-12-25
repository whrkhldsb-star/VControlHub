import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PwaRegister } from "../pwa-register";
import { ToastProvider } from "../toast-provider";
import { I18nProvider } from "@/lib/i18n/provider";

const swState = vi.hoisted(() => ({
  supported: true,
  registerImpl: null as ((scope: string) => Promise<unknown>) | null,
  waiting: null as (ServiceWorker & { postMessage: ReturnType<typeof vi.fn> }) | null,
  installing: null as ServiceWorker | null,
  active: null as (ServiceWorker & { postMessage: ReturnType<typeof vi.fn> }) | null,
}));

function renderPwa() {
  return render(
    <I18nProvider>
      <ToastProvider>
        <PwaRegister />
      </ToastProvider>
    </I18nProvider>,
  );
}

beforeEach(() => {
  swState.supported = true;
  swState.registerImpl = null;
  swState.waiting = null;
  swState.installing = null;
  swState.active = { postMessage: vi.fn() } as unknown as ServiceWorker & { postMessage: ReturnType<typeof vi.fn> };

  Object.defineProperty(navigator, "onLine", {
    configurable: true,
    value: true,
  });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
  });

  const fakeRegister = vi.fn(async (script: string, options?: { scope?: string }) => {
    if (swState.registerImpl) {
      return swState.registerImpl(options?.scope ?? "/");
    }
    return {
      scope: options?.scope ?? "/",
      scriptURL: script,
      waiting: swState.waiting,
      installing: swState.installing,
      active: swState.active,
      pushManager: {} as PushManager,
      update: () => Promise.resolve(undefined),
      unregister: () => Promise.resolve(true),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: () => true,
      onupdatefound: null,
    } as unknown as ServiceWorkerRegistration;
  });

  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: {
      register: fakeRegister,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      controller: null,
      ready: Promise.resolve({} as ServiceWorkerRegistration),
    } as unknown as ServiceWorkerContainer,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("PwaRegister", () => {
  it("does not attach update listeners when registration finishes after unmount", async () => {
    let finish!: (value: unknown) => void;
    const addEventListener = vi.fn();
    swState.registerImpl = () => new Promise(resolve => { finish = resolve; });
    renderPwa().unmount();
    await act(async () => { finish({ scope: "/", waiting: null, addEventListener }); });
    expect(addEventListener).not.toHaveBeenCalled();
  });
  it("renders no DOM nodes of its own when online and no update is available", () => {
    const { container } = render(
      <>
        <span data-testid="marker" />
        <I18nProvider>
          <ToastProvider>
            <PwaRegister />
          </ToastProvider>
        </I18nProvider>
      </>,
    );
    expect(screen.getByTestId("marker")).toBeInTheDocument();
    expect(container.textContent ?? "").not.toContain("[VControlHub PWA]");
  });

  it("registers /sw.js with scope / on mount", async () => {
    const register = (navigator.serviceWorker as unknown as { register: ReturnType<typeof vi.fn> }).register;
    renderPwa();
    await waitFor(() => expect(register).toHaveBeenCalledWith("/sw.js", { scope: "/" }));
  });

  it("does not send authenticated routes to the service worker cache", async () => {
    renderPwa();
    await waitFor(() => expect(navigator.serviceWorker.register).toHaveBeenCalled());
    expect(swState.active?.postMessage).not.toHaveBeenCalled();
  });

  it("gracefully no-ops when navigator.serviceWorker is absent", () => {
    const register = (navigator.serviceWorker as unknown as { register: ReturnType<typeof vi.fn> }).register;
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: undefined,
    });
    renderPwa();
    expect(register).not.toHaveBeenCalled();
    expect(screen.queryByText(/service worker registration failed/i)).not.toBeInTheDocument();
  });

  it("shows an offline banner when the browser goes offline", async () => {
    renderPwa();
    fireEvent(window, new Event("offline"));
    expect(await screen.findByText(/网络已断开/)).toBeInTheDocument();
  });

  it("does not advertise a first install while it is waiting for activation", async () => {
    swState.active = null;
    swState.waiting = { postMessage: vi.fn() } as typeof swState.waiting;
    await act(async () => { renderPwa(); });
    expect(screen.queryByText("新版本可用")).not.toBeInTheDocument();
  });

  it("distinguishes a first install claiming this page from a subsequent replacement", async () => {
    const first = Object.assign(new EventTarget(), { state: "installing" });
    const registration = Object.assign(new EventTarget(), {
      active: null as typeof first | null,
      installing: first,
    });
    swState.registerImpl = async () => registration;
    await act(async () => { renderPwa(); });
    act(() => {
      registration.dispatchEvent(new Event("updatefound"));
      first.state = "installed";
      registration.active = first;
      Object.defineProperty(navigator.serviceWorker, "controller", { value: first });
      first.dispatchEvent(new Event("statechange"));
    });
    expect(screen.queryByText("新版本可用")).not.toBeInTheDocument();

    act(() => {
      const replacement = Object.assign(new EventTarget(), { state: "installing" });
      registration.installing = replacement;
      registration.dispatchEvent(new Event("updatefound"));
      replacement.state = "installed";
      replacement.dispatchEvent(new Event("statechange"));
    });
    expect(screen.getByText("新版本可用")).toBeInTheDocument();
  });

  it("shows a refresh prompt when a waiting service worker is present", async () => {
    const postMessage = vi.fn();
    swState.waiting = { postMessage } as unknown as ServiceWorker & { postMessage: ReturnType<typeof vi.fn> };
    renderPwa();
    const refresh = await screen.findByRole("button", { name: "立即刷新" });
    fireEvent.click(refresh);
    expect(postMessage).toHaveBeenCalledWith({ type: "VCH_PWA_SKIP_WAITING" });
  });
});
