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
