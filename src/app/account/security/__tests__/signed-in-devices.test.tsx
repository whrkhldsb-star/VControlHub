/**
 * The security page lists the devices the account is signed in on: browser and system in words, the address,
 * when it signed in and was last used, the one in use marked. Signing another out asks nothing, says so in a
 * toast, and its row goes.
 */
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { SignedInDevice } from "@/lib/auth/user-agent-label";
import { api } from "@/lib/http/api-client";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { SignedInDevices } from "../signed-in-devices";

vi.mock("@/lib/http/api-client", () => ({ api: { get: vi.fn(), post: vi.fn() } }));

const now = Date.now();
const device = (id: string, overrides: Partial<SignedInDevice>): SignedInDevice => ({
  id, current: false, browser: "chrome", system: "windows", ip: "198.51.100.1", userAgent: "UA",
  signedInAt: new Date(now - 86_400_000).toISOString(), lastSeenAt: new Date(now - 5 * 60_000).toISOString(), ...overrides,
});
const HERE = device("here-sid-aaaaaaaaaaaaaa", { current: true, lastSeenAt: new Date(now).toISOString() });
const PHONE = device("phone-sid-aaaaaaaaaaaaa", { browser: "safari", system: "iphone", ip: "203.0.113.2" });
const TABLET = device("tablet-sid-aaaaaaaaaaaa", { browser: "edge", system: "android", ip: "203.0.113.3" });
const UNKNOWN = device("script-sid-aaaaaaaaaaaa", { browser: null, system: null, ip: null });

beforeEach(() => vi.clearAllMocks());

const rows = () => screen.getAllByRole("heading", { level: 3 }).map((heading) => heading.textContent);

describe("SignedInDevices", () => {
  it("lists the devices in words with the one in use first and marked", async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ devices: [HERE, PHONE, UNKNOWN], truncated: false });
    renderWithI18n(<SignedInDevices />, { locale: "zh" });
    expect(await screen.findByText("Chrome · Windows")).toBeInTheDocument();
    expect(rows()).toEqual(["Chrome · Windows", "Safari · iPhone", "未知浏览器 · 未知系统"]);
    expect(screen.getByText("此设备")).toBeInTheDocument();
    expect(screen.getByText("现在")).toBeInTheDocument();
    expect(screen.getAllByText("5 分钟前")).toHaveLength(2);
    expect(screen.getByText("203.0.113.2")).toBeInTheDocument();
    // "退出" stands on every row but the one in use.
    expect(screen.getAllByRole("button", { name: "退出" })).toHaveLength(2);
    expect(screen.getByRole("button", { name: "退出其他所有设备" })).toBeEnabled();
  });

  it("signs one device out without asking, says so, and the row goes", async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ devices: [HERE, PHONE, TABLET], truncated: false });
    vi.mocked(api.post).mockResolvedValueOnce({ signedOut: 1 });
    renderWithI18n(<SignedInDevices />, { locale: "en" });
    await screen.findByText("Safari · iPhone");
    const phoneRow = screen.getByText("Safari · iPhone").closest("[data-list-row]") as HTMLElement;
    await act(async () => { fireEvent.click(within(phoneRow).getByRole("button", { name: "Sign out" })); });
    expect(api.post).toHaveBeenCalledWith("/api/account/sessions/signout", { id: PHONE.id });
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(screen.queryByText("Safari · iPhone")).toBeNull());
    expect(screen.getByText("Safari · iPhone is signed out. It can sign in again.")).toBeInTheDocument();
    expect(rows()).toEqual(["Chrome · Windows", "Edge · Android"]);
  });

  it("signs all others out and keeps this one", async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ devices: [HERE, PHONE, TABLET], truncated: false });
    vi.mocked(api.post).mockResolvedValueOnce({ signedOut: 2 });
    renderWithI18n(<SignedInDevices />, { locale: "en" });
    await screen.findByText("Safari · iPhone");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Sign out all other devices" })); });
    expect(api.post).toHaveBeenCalledWith("/api/account/sessions/signout-others");
    await waitFor(() => expect(rows()).toEqual(["Chrome · Windows"]));
    expect(screen.getByText("2 other devices are signed out. They can sign in again.")).toBeInTheDocument();
    expect(screen.getByText("No other device is signed in to this account.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Sign out all other devices" })).toBeNull();
  });

  it("says when no other device is signed in", async () => {
    vi.mocked(api.get).mockResolvedValueOnce({ devices: [HERE], truncated: false });
    renderWithI18n(<SignedInDevices />, { locale: "zh" });
    expect(await screen.findByText("没有其他设备登录此账号。")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "退出其他所有设备" })).toBeNull();
  });

  it("says when the list cannot be read and reads it again on request", async () => {
    vi.mocked(api.get).mockRejectedValueOnce(new Error("database unavailable")).mockResolvedValueOnce({ devices: [HERE], truncated: false });
    renderWithI18n(<SignedInDevices />, { locale: "en" });
    expect(await screen.findByText("Could not read the signed-in devices")).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Retry" })); });
    expect(await screen.findByText("Chrome · Windows")).toBeInTheDocument();
  });

  it("keeps a failed sign-out's row and says why", async () => {
    vi.mocked(api.get).mockResolvedValue({ devices: [HERE, PHONE], truncated: false });
    vi.mocked(api.post).mockRejectedValueOnce(new Error("This device is no longer signed in to your account"));
    renderWithI18n(<SignedInDevices />, { locale: "en" });
    await screen.findByText("Safari · iPhone");
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Sign out" })); });
    expect(await screen.findByText("This device is no longer signed in to your account")).toBeInTheDocument();
    expect(api.get).toHaveBeenCalledTimes(2);
  });

  it("shows ten rows before show all", async () => {
    const many = [HERE, ...Array.from({ length: 12 }, (_, i) => device(`device-${String(i).padStart(2, "0")}-aaaaaaaaaaaa`, {}))];
    vi.mocked(api.get).mockResolvedValueOnce({ devices: many, truncated: false });
    renderWithI18n(<SignedInDevices />, { locale: "en" });
    await screen.findAllByText("Chrome · Windows");
    expect(screen.getAllByRole("heading", { level: 3 })).toHaveLength(10);
    fireEvent.click(screen.getByRole("button", { name: "Show all 13" }));
    expect(screen.getAllByRole("heading", { level: 3 })).toHaveLength(13);
  });
});
