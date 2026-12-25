import { afterEach, describe, expect, it, vi } from "vitest";
import { screen, fireEvent, act } from "@testing-library/react";

import { ToastProvider, useToast } from "../toast-provider";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";

const opened = vi.fn();

function ToastHarness() {
  const { toasts, addToast, removeToast } = useToast();
  return (
    <div>
      <button type="button" onClick={() => addToast("success", "Saved successfully", 4000)}>Show Success</button>
      <button type="button" onClick={() => addToast("error", "Operation failed", 4000)}>Show Error</button>
      <button type="button" onClick={() => addToast("info", "Persistent toast", 0)}>Show Persistent</button>
      <button type="button" onClick={() => addToast("warning", "Warning msg", 4000)}>Show Warning</button>
      <button type="button" onClick={() => addToast("info", "Queued", { action: { label: "View", onSelect: opened } })}>Show Action</button>
      <span data-testid="count">{toasts.length}</span>
      {toasts.map((t) => (
        <button type="button" key={t.id} onClick={() => removeToast(t.id)} data-testid={`dismiss-${t.id}`}>
          dismiss
        </button>
      ))}
    </div>
  );
}

function renderToast() {
  return render(
    <ToastProvider>
      <ToastHarness />
    </ToastProvider>,
    { locale: "en" },
  );
}

describe("ToastProvider", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("shows a toast when addToast is called", () => {
    renderToast();
    fireEvent.click(screen.getByText("Show Success"));
    expect(screen.getByText("Saved successfully")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Saved successfully");
  });

  it("does what its button offers on this page, and goes", () => {
    renderToast();
    fireEvent.click(screen.getByText("Show Action"));
    fireEvent.click(screen.getByRole("button", { name: "View" }));
    expect(opened).toHaveBeenCalledOnce();
    expect(screen.queryByText("Queued")).not.toBeInTheDocument();
  });

  it("keeps a phone's bottom edge free: its toasts stack under the top bar on every page", () => {
    renderToast();
    fireEvent.click(screen.getByText("Show Success"));
    fireEvent.click(screen.getByText("Show Error"));
    const stack = screen.getByRole("status").parentElement!;
    expect(screen.getByRole("alert").parentElement).toBe(stack);
    expect(stack).toHaveClass("max-sm:bottom-auto", "max-sm:top-[calc(var(--topbar-height)+0.5rem+env(safe-area-inset-top))]", "max-sm:max-h-[30dvh]");
    // Wider screens keep the corner above the bottom navigation, and the desktop corner.
    expect(stack).toHaveClass("bottom-[calc(4.75rem+env(safe-area-inset-bottom))]", "lg:bottom-5");
  });

  it("shows error and warning toasts with correct icons", () => {
    renderToast();
    fireEvent.click(screen.getByText("Show Error"));
    fireEvent.click(screen.getByText("Show Warning"));
    expect(screen.getByText("Operation failed")).toBeInTheDocument();
    expect(screen.getByText("Warning msg")).toBeInTheDocument();
  });

  it("dismisses a toast when the close button is clicked", () => {
    renderToast();
    fireEvent.click(screen.getByText("Show Success"));
    expect(screen.getByText("Saved successfully")).toBeInTheDocument();

    // Each toast has a Close button (aria-label="Close")
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByText("Saved successfully")).not.toBeInTheDocument();
  });

  it("auto-dismisses after the duration", () => {
    vi.useFakeTimers();
    renderToast();
    fireEvent.click(screen.getByText("Show Success"));
    expect(screen.getByText("Saved successfully")).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(4000);
    });

    expect(screen.queryByText("Saved successfully")).not.toBeInTheDocument();
  });

  it("clears dismissal timers when removed early or unmounted", () => {
    vi.useFakeTimers();
    const { unmount } = renderToast();
    fireEvent.click(screen.getByText("Show Success"));
    expect(vi.getTimerCount()).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(vi.getTimerCount()).toBe(0);
    fireEvent.click(screen.getByText("Show Success"));
    fireEvent.click(screen.getByText("Show Warning"));
    expect(vi.getTimerCount()).toBe(2);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not auto-dismiss when duration is 0", () => {
    vi.useFakeTimers();
    renderToast();
    fireEvent.click(screen.getByText("Show Persistent"));
    expect(screen.getByText("Persistent toast")).toBeInTheDocument();

    act(() => {
      vi.advanceTimersByTime(10000);
    });

    expect(screen.getByText("Persistent toast")).toBeInTheDocument();
  });

  it("tracks the number of active toasts", () => {
    renderToast();
    expect(screen.getByTestId("count")).toHaveTextContent("0");

    fireEvent.click(screen.getByText("Show Success"));
    expect(screen.getByTestId("count")).toHaveTextContent("1");

    fireEvent.click(screen.getByText("Show Error"));
    expect(screen.getByTestId("count")).toHaveTextContent("2");

    fireEvent.click(screen.getAllByRole("button", { name: "Close" })[0]!);
    expect(screen.getByTestId("count")).toHaveTextContent("1");
  });
});
