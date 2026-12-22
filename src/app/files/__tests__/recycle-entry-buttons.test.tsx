import { act, fireEvent, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
import { PermanentDeleteButton } from "../permanent-delete-button";
import { RestoreButton } from "../restore-button";

const mocks = vi.hoisted(() => ({ post: vi.fn(), remove: vi.fn(), refresh: vi.fn() }));
vi.mock("@/lib/http/api-client", () => ({ api: { post: mocks.post, delete: mocks.remove } }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh }) }));
vi.mock("@/lib/auth/session-context", () => ({ useSessionGate: () => ({ currentTeamId: "customer" }) }));
const version = { deletedAt: "2026-10-20T06:31:00.000Z", deleteBatchId: "batch-1" };

beforeEach(() => { vi.resetAllMocks(); });

it("submits the displayed version and refreshes only after a successful restore", async () => {
  const onRefresh = vi.fn();
  mocks.post.mockRejectedValueOnce(new Error("Version changed")).mockResolvedValueOnce({ success: "a.txt restored as a (2).txt", restored: { storageNodeId: "node 1", relativePath: "docs/a (2).txt" } });
  renderWithI18n(<RestoreButton fileEntryId="entry" {...version} onRefresh={onRefresh} />, { locale: "en" });
  const restore = screen.getByRole("button", { name: "Restore" });
  await act(async () => { fireEvent.click(restore); });
  expect(await screen.findByText("Version changed")).toBeVisible();
  expect(onRefresh).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(restore); });
  expect(mocks.post).toHaveBeenCalledWith("/api/files/recycle-bin/entry", version, { expectedTeamId: "customer" });
  expect(onRefresh).toHaveBeenCalledOnce();
  // The row is gone with the refresh: the answer stands apart from it and leads to the file.
  expect(screen.queryByText("Version changed")).not.toBeInTheDocument();
  expect(screen.getByText("a.txt restored as a (2).txt")).toBeVisible();
  expect(screen.getByRole("link", { name: "Open its folder" })).toHaveAttribute("href", "/files?nodeId=node%201&path=docs");
  expect(mocks.refresh).not.toHaveBeenCalled();
});

it("requires confirmation and sends the version in the permanent-delete body", async () => {
  mocks.remove.mockResolvedValueOnce({ success: "Removed" });
  renderWithI18n(<PermanentDeleteButton fileEntryId="entry" entryName="a.txt" {...version} />, { locale: "en" });
  fireEvent.click(screen.getByRole("button"));
  expect(mocks.remove).not.toHaveBeenCalled();
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Delete" })); });
  expect(mocks.remove).toHaveBeenCalledWith("/api/files/recycle-bin/entry", {
    expectedTeamId: "customer", body: JSON.stringify(version),
  });
  expect(mocks.refresh).toHaveBeenCalledOnce();
});
