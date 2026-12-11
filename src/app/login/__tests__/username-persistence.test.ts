/**
 * Fable UX audit, wave 4A — regression tests for the Shard 2 findings (servers, quick services, remote
 * desktop, password, settings) and their UX polish.
 *
 *   S2-P2-1   Quick Services: a queued job was followed for 8 seconds, then forgotten; failures said nothing
 *   S2-P2-2   Add VPS / Add SSH key in the all-customers view failed only after the form was filled in
 *   S2-P2-3   the duplicate-host guard ignored the port and the kind of node
 *   S2-P2-5   Windows nodes took only a public IPv4 literal, even from a platform administrator
 *   S2-P2-6   every remote-desktop failure read "connection failed"
 *   S2-P2-7   a server transfer listed its blockers only after it was confirmed, and refused stale pages vaguely
 *   S2-P2-8   one SSH terminal per server; a connected shell closed on a misclick
 *   S2-P2-10  policy mistakes spent the five tries of the current password
 *   S2-P2-12  SMTP and Telegram could not be tested before the first real alert
 *   S2-P2-13  the approval-policy preview asked for raw server ids
 *   S2-P2-15  Turnstile could be turned on with a pair of keys that refuses every login
 *   polish    batch limit message, direct-gateway audit domain, login detail/username, 2FA paste, settings diff
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";

const db = vi.hoisted(() => {
  const model = () => ({
    findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), count: vi.fn(), update: vi.fn(), updateMany: vi.fn(),
    create: vi.fn(), createMany: vi.fn(), deleteMany: vi.fn(), upsert: vi.fn(),
  });
  return {
    $transaction: vi.fn(), $queryRaw: vi.fn(), $executeRaw: vi.fn(),
    job: model(), team: model(), server: model(), setting: model(), user: model(), storageNode: model(),
    imageUpload: model(), agentFileCall: model(), auditLog: model(), quickService: model(),
  };
});

import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";

beforeEach(() => {
  vi.clearAllMocks();
  db.$transaction.mockImplementation(async (fn: (tx: typeof db) => unknown) => fn(db));
  db.$queryRaw.mockResolvedValue([]);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/* ── UX polish ──────────────────────────────────────────────────── */

describe("Shard 2 polish", () => {
  it("keeps the typed user name across a refused sign-in, in this tab only", async () => {
    const { LoginUsernameField, REMEMBERED_LOGIN_USERNAME_KEY } = await import("@/app/login/login-username-field");
    const page = (restore: boolean) => renderWithI18n(createElement("form", null,
      createElement(LoginUsernameField, { label: "User name", placeholder: "", restoreAfterFailure: restore }),
      createElement("input", { name: "password", "aria-label": "Password" })));
    const first = page(false);
    const input = screen.getByLabelText("User name") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "alice " } });
    fireEvent.submit(input.form!);
    expect(window.sessionStorage.getItem(REMEMBERED_LOGIN_USERNAME_KEY)).toBe("alice");
    first.unmount();

    page(true);
    await waitFor(() => expect(screen.getByLabelText("User name")).toHaveValue("alice"));
    expect(screen.getByLabelText("Password")).toHaveFocus();
  });
});
