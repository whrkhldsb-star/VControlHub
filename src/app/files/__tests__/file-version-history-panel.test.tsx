import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { api, ApiError } from "@/lib/http/api-client";
import { t } from "@/lib/i18n/translations";
import { FileVersionHistoryPanel } from "../file-version-history-panel";

vi.mock("@/lib/http/api-client", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/http/api-client")>(),
  api: { get: vi.fn(), post: vi.fn() },
}));
vi.mock("@/lib/i18n/use-locale", () => ({
  useI18n: () => ({ locale: "zh", t: (key: string, vars?: Record<string, string | number>) => t(key, "zh", vars) }),
}));

const version = {
  id: "ver_1",
  versionNumber: 1,
  name: "notes.txt",
  sizeBytes: 8,
  checksumSha256: "abc",
  reason: "MANUAL" as const,
  note: null,
  createdByName: "admin",
  createdAt: "2026-10-20T00:00:00.000Z",
};

describe("FileVersionHistoryPanel restore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("asks again, saying the restore cannot be undone, when no snapshot of the current content could be saved", async () => {
    // The confirmation promised a snapshot first; when none could be saved the
    // restore used to go ahead and the current content was lost for good.
    const unsafe = "无法先保存当前内容的快照";
    vi.mocked(api.get).mockResolvedValue({ versions: [version] });
    vi.mocked(api.post).mockImplementation(async (url) => {
      if (!String(url).includes("allowWithoutRestorePoint=1")) throw new ApiError(409, { code: "CONFLICT", message: unsafe, details: { reason: "restore-point-unavailable" } });
      return { success: true };
    });
    const onNotify = vi.fn();
    const user = userEvent.setup();
    render(<FileVersionHistoryPanel fileEntryId="fe_1" canWrite onNotify={onNotify} />);

    await user.click(await screen.findByRole("button", { name: t("fileVersionHistory.restore", "zh") }));
    await user.click(screen.getByRole("button", { name: t("fileVersionHistory.restoreConfirmBtn", "zh") }));

    expect(await screen.findByText(unsafe)).toBeInTheDocument();
    expect(onNotify).not.toHaveBeenCalledWith("success", expect.anything());
    await user.click(screen.getByRole("button", { name: t("fileVersionHistory.restoreWithoutSnapshotBtn", "zh") }));

    await waitFor(() => expect(onNotify).toHaveBeenCalledWith("success", t("fileVersionHistory.restoreSuccess", "zh")));
    expect(vi.mocked(api.post).mock.calls.map(([url]) => url)).toEqual([
      "/api/files/fe_1/versions/ver_1/restore",
      "/api/files/fe_1/versions/ver_1/restore?allowWithoutRestorePoint=1",
    ]);
  });

  it("says what failed when loading or restoring fails with an error that carries no message", async () => {
    vi.mocked(api.get).mockRejectedValueOnce(new Error(""));
    const onNotify = vi.fn();
    const user = userEvent.setup();
    const { unmount } = render(<FileVersionHistoryPanel fileEntryId="fe_1" canWrite onNotify={onNotify} />);
    await waitFor(() => expect(onNotify).toHaveBeenCalledWith("error", t("fileVersionHistory.loadError", "zh")));
    unmount();

    vi.mocked(api.get).mockResolvedValue({ versions: [version] });
    vi.mocked(api.post).mockRejectedValueOnce(new Error(""));
    render(<FileVersionHistoryPanel fileEntryId="fe_1" canWrite onNotify={onNotify} />);
    await user.click(await screen.findByRole("button", { name: t("fileVersionHistory.restore", "zh") }));
    await user.click(screen.getByRole("button", { name: t("fileVersionHistory.restoreConfirmBtn", "zh") }));
    await waitFor(() => expect(onNotify).toHaveBeenCalledWith("error", t("fileVersionHistory.restoreError", "zh")));
    expect(onNotify).not.toHaveBeenCalledWith("error", "");
  });
});
