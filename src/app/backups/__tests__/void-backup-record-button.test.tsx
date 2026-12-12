import { renderWithI18n as render } from "@/lib/i18n/__tests__/test-helpers";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi, beforeEach } from "vitest";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    post: vi.fn(),
    refresh: vi.fn(),
  },
}));

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh }) }));
vi.mock("@/lib/http/api-client", () => ({ api: { post: mocks.post } }));

import { VoidBackupRecordButton } from "../void-backup-record-button";

describe("VoidBackupRecordButton", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.post.mockResolvedValue({ backup: { id: "bak1", status: "FAILED" } });
  });

  it("requires inline confirmation before marking pending backup records void", async () => {
    render(<VoidBackupRecordButton backupId="bak1" status="PENDING" />);

    fireEvent.click(screen.getByRole("button", { name: "标记作废" }));
    expect(mocks.post).not.toHaveBeenCalled();
    expect(screen.getByText(/请再次确认/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "确认作废" }));

    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith("/api/backups/bak1/void", {
      reason: expect.stringContaining("手动作废"),
    }));
    await waitFor(() => expect(screen.getByText("已标记为作废记录")).toBeInTheDocument());
    expect(mocks.refresh).toHaveBeenCalled();
  });

  it("disables voiding completed and running backup records", () => {
    const { rerender } = render(<VoidBackupRecordButton backupId="bak1" status="COMPLETED" />);
    expect(screen.getByRole("button", { name: "标记作废" })).toBeDisabled();

    rerender(<VoidBackupRecordButton backupId="bak1" status="RUNNING" />);
    expect(screen.getByRole("button", { name: "标记作废" })).toBeDisabled();
  });
});
