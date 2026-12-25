import { act, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { api } from "@/lib/http/api-client";
import { DirectCommandComposer } from "@/components/command/direct-command-composer";

vi.mock("@/lib/http/api-client", () => ({ api: { post: vi.fn(), get: vi.fn() } }));
// A finished receipt offers the command output, which navigates.
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/commands",
  useSearchParams: () => new URLSearchParams(),
}));

const servers = [{ id: "a", name: "Alpha", host: "a.local" }];
const status = () => document.querySelector("[data-receipt-status]")?.getAttribute("data-receipt-status");

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.mocked(api.get).mockReset();
  vi.mocked(api.post).mockReset().mockImplementation(async (url) => {
    if (url === "/api/commands") return { command: { id: "cmd-1", status: "PENDING_APPROVAL", riskLevel: "low", targets: [{}] } };
    return { preview: { riskLevel: "low", riskReasons: ["low.readonly_inspect"], denylisted: false, requiresApproval: false } };
  });
});
afterEach(() => vi.useRealTimers());

async function dispatch() {
  const view = renderWithI18n(<DirectCommandComposer servers={servers} allowDirectExecution canReadRequests initial={{ command: "uptime", serverIds: ["a"] }} />, { locale: "en" });
  await act(async () => {});
  expect(screen.getByText("Inspects system state without changing it.")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Confirm and run now" }));
  await act(async () => {});
  expect(screen.getByText("Command receipt")).toBeVisible();
  expect(api.get).not.toHaveBeenCalled();
  return view;
}

/**
 * The receipt follows its request every few seconds. A read slower than the interval overlapped the next one, and
 * whichever answered last won: "succeeded" could turn back into "running".
 */
it("reads the receipt one request at a time, so an older answer never overwrites a newer one", async () => {
  await dispatch();
  expect(status()).toBe("PENDING_APPROVAL");
  const slow = deferred<{ command: { status: string } }>();
  vi.mocked(api.get).mockReturnValueOnce(slow.promise).mockResolvedValueOnce({ command: { status: "SUCCEEDED" } });

  act(() => { vi.advanceTimersByTime(4_000); });
  act(() => { vi.advanceTimersByTime(4_000); });
  expect(api.get).toHaveBeenCalledTimes(1);

  await act(async () => { slow.resolve({ command: { status: "RUNNING" } }); });
  expect(status()).toBe("RUNNING");
  await act(async () => { vi.advanceTimersByTime(4_000); });
  expect(api.get).toHaveBeenCalledTimes(2);
  expect(status()).toBe("SUCCEEDED");
  // A finished request is no longer followed.
  act(() => { vi.advanceTimersByTime(20_000); });
  expect(api.get).toHaveBeenCalledTimes(2);
});

it("stops promising live updates and never reports a rejected command as queued", async () => {
  await dispatch();
  vi.mocked(api.get).mockResolvedValueOnce({ command: { status: "REJECTED" } });
  await act(async () => { vi.advanceTimersByTime(4_000); });
  expect(status()).toBe("REJECTED");
  expect(screen.queryByText(/submitted to the execution queue|updates by itself/)).toBeNull();
});

it("abandons a read in flight when the receipt is left", async () => {
  const view = await dispatch();
  vi.mocked(api.get).mockReturnValueOnce(new Promise(() => undefined));
  act(() => { vi.advanceTimersByTime(4_000); });
  expect(api.get).toHaveBeenCalledTimes(1);
  const signal = (vi.mocked(api.get).mock.calls[0]![1] as { signal: AbortSignal }).signal;
  expect(signal.aborted).toBe(false);
  view.unmount();
  expect(signal.aborted).toBe(true);
});

it("shows what each server answered as it arrives, without another click", async () => {
  await dispatch();
  const answer = (status: string, stdout: string | null, exitCode: number | null) => ({ command: { status, targets: [{ id: "t1", status, exitCode, stdout, stderr: null, executionChannel: "SSH", server: { id: "a", name: "Alpha" } }] } });
  vi.mocked(api.get).mockResolvedValueOnce(answer("RUNNING", "tick 1\n", null)).mockResolvedValueOnce(answer("COMPLETED", "tick 1\ntick 2\n", 0));
  expect(screen.queryByText(/1 server/)).toBeNull();
  await act(async () => { vi.advanceTimersByTime(4_000); });
  expect(screen.getByText("1 server: 1 running")).toBeVisible();
  expect(screen.getByText("tick 1")).toBeVisible();
  await act(async () => { vi.advanceTimersByTime(4_000); });
  expect(screen.getByText("1 server: 1 succeeded")).toBeVisible();
  expect(screen.getByText(/tick 2/)).toBeVisible();
  expect(screen.queryByRole("button", { name: /output/i })).toBeNull();
});
