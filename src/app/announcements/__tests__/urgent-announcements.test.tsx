import { act, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { api } from "@/lib/http/api-client";
import { UrgentAnnouncements } from "../urgent-announcements";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn() } }));
vi.mock("next/navigation", () => ({ usePathname: () => "/notifications" }));

const urgent = { id: "a", title: "紧急维护", expiresAt: null };

afterEach(() => {
  localStorage.clear();
  vi.useRealTimers();
});

it("links to the specific announcement and remembers dismissal per user and announcement", async () => {
  const user = userEvent.setup();
  vi.mocked(api.get).mockResolvedValue({ announcements: [urgent, { ...urgent, id: "b", title: "紧急升级" }], now: 0 });
  const first = render(<UrgentAnnouncements userId="reader" />);
  expect(await screen.findByRole("link", { name: "紧急维护" })).toHaveAttribute("href", "/announcements?id=a");
  await user.click(screen.getByRole("button", { name: "关闭紧急公告：紧急维护" }));
  first.unmount();
  const second = render(<UrgentAnnouncements userId="reader" />);
  expect(await screen.findByText("紧急升级")).toBeVisible();
  expect(screen.queryByText("紧急维护")).toBeNull();
  second.unmount();
  render(<UrgentAnnouncements userId="another" />);
  expect(await screen.findByText("紧急维护")).toBeVisible();
});

it("also retires a banner dismissed in another tab of this browser", async () => {
  vi.mocked(api.get).mockResolvedValue({ announcements: [urgent], now: 0 });
  render(<UrgentAnnouncements userId="reader" />);
  expect(await screen.findByText(urgent.title)).toBeVisible();
  const key = "vch:announcement:reader:a";
  act(() => {
    localStorage.setItem(key, "1");
    window.dispatchEvent(new StorageEvent("storage", { key, newValue: "1" }));
  });
  // The store subscription is attached after the first paint, which this test does not order against the event.
  await waitFor(() => expect(screen.queryByText(urgent.title)).toBeNull());
});

it("retires the banner at the server expiry time between refreshes", async () => {
  vi.useFakeTimers();
  vi.mocked(api.get).mockResolvedValue({ announcements: [{ ...urgent, expiresAt: new Date(5000).toISOString() }], now: 4000 });
  await act(async () => { render(<UrgentAnnouncements userId="reader" />); });
  expect(screen.getByText("紧急维护")).toBeVisible();
  await act(async () => { vi.advanceTimersByTime(1000); });
  expect(screen.queryByText("紧急维护")).toBeNull();
});
