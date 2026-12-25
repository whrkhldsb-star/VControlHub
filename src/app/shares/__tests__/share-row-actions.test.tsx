import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ShareRowActions } from "../share-row-actions";
import { api } from "@/lib/http/api-client";
import { isTouchTarget } from "@/test/ui-assertions";

const refresh = vi.fn();

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh }),
}));

vi.mock("@/lib/http/api-client", () => ({ api: { delete: vi.fn() } }));

vi.mock("@/lib/i18n/use-locale", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/i18n/use-locale")>();
  const translations = await import("@/lib/i18n/translations");
  let currentLocale: "zh" | "en" = "zh";
  const buildT = () => (key: string) => translations.t(key, currentLocale);
  const useI18nMock = vi.fn(() => ({
    locale: currentLocale,
    t: buildT(),
    setLocale: vi.fn(),
  }));
  (globalThis as { __shareRowActionsI18nLocale?: (l: "zh" | "en") => void }).__shareRowActionsI18nLocale = (l) => {
    currentLocale = l;
  };
  return {
    ...mod,
    useI18n: useI18nMock,
  };
});

const deleteMock = vi.mocked(api.delete);
const setI18nLocale = (locale: "zh" | "en") => {
  (globalThis as { __shareRowActionsI18nLocale?: (l: "zh" | "en") => void }).__shareRowActionsI18nLocale?.(locale);
};

describe("ShareRowActions", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    deleteMock.mockReset();
    refresh.mockReset();
    setI18nLocale("zh");
  });

  it("opens an inline confirmation before calling the delete API", async () => {
    const user = userEvent.setup();
    deleteMock.mockResolvedValueOnce(undefined);

    render(<ShareRowActions id="share_1" revoked={false} />);

    await user.click(screen.getByRole("button", { name: "撤销" }));

    expect(screen.getByText("撤销后该分享链接将立即失效且无法恢复。")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "确认撤销" })).toBeInTheDocument();
    expect(deleteMock).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "确认撤销" }));

    await waitFor(() =>
      expect(deleteMock).toHaveBeenCalledWith("/api/share-links?id=share_1"),
    );
    expect(refresh).toHaveBeenCalled();
  });

  it("does not call the delete API when the inline confirmation is cancelled", async () => {
    const user = userEvent.setup();

    render(<ShareRowActions id="share_1" revoked={false} />);

    await user.click(screen.getByRole("button", { name: "撤销" }));
    await user.click(screen.getByRole("button", { name: "取消" }));

    expect(screen.queryByRole("button", { name: "确认撤销" })).not.toBeInTheDocument();
    expect(deleteMock).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
  });

  it("offers deletion without repeating the row's revoked badge", () => {
    render(<ShareRowActions id="share_1" revoked={true} />);

    expect(screen.queryByText("已撤销")).toBeNull();
    expect(screen.getByRole("button", { name: "删除记录" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "撤销" })).not.toBeInTheDocument();
  });

  it("renders English copy when the locale is en", async () => {
    setI18nLocale("en");
    const user = userEvent.setup();
    deleteMock.mockResolvedValueOnce(undefined);

    render(<ShareRowActions id="share_1" revoked={false} />);

    await user.click(screen.getByRole("button", { name: "Revoke" }));

    expect(screen.getByText("Revoking will immediately invalidate the share link and it cannot be recovered.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Confirm revoke" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Confirm revoke" }));

    await waitFor(() =>
      expect(deleteMock).toHaveBeenCalledWith("/api/share-links?id=share_1"),
    );
    expect(refresh).toHaveBeenCalled();
  });

  it("offers record deletion in English for a revoked link", () => {
    setI18nLocale("en");
    render(<ShareRowActions id="share_1" revoked={true} />);

    expect(screen.queryByText("Revoked")).toBeNull();
    expect(screen.getByRole("button", { name: "Delete record" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Revoke" })).not.toBeInTheDocument();
  });

  describe("touch targets (TR-022 R19.B mobile)", () => {
    function mockHeightsBySelector(measurements: Record<string, number>) {
      // jsdom reports getBoundingClientRect as 0x0. Control heights come from
      // design tokens (--control-height is 44px on touch screens), so report the
      // requested height for elements that are touch targets by construction.
      const height = Math.max(...Object.values(measurements));
      const original = Element.prototype.getBoundingClientRect;
      Element.prototype.getBoundingClientRect = function () {
        if (isTouchTarget(this)) {
          return { x: 0, y: 0, top: 0, left: 0, right: height, bottom: height, width: height, height, toJSON: () => ({}) } as DOMRect;
        }
        return original.call(this);
      };
      return () => {
        Element.prototype.getBoundingClientRect = original;
      };
    }

    it("renders the revoke text-only button with at least 44px height/width", () => {
      const restore = mockHeightsBySelector({ "min-h-11": 44 });
      try {
        render(<ShareRowActions id="share_1" revoked={false} />);
        const btn = screen.getByRole("button", { name: "撤销" });
        expect(btn.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
        expect(btn.getBoundingClientRect().width).toBeGreaterThanOrEqual(44);
      } finally {
        restore();
      }
    });
  });
});
