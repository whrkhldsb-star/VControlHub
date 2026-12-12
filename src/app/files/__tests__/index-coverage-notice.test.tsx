import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { renderWithI18n } from "@/lib/i18n/__tests__/test-helpers";
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

const reindex = vi.hoisted(() => vi.fn());
vi.mock("@/lib/http/api-client", () => ({ api: { post: reindex } }));

import { IndexCoverageNotice } from "../index-coverage-notice";

/**
 * S3-P1-6: a filename search (like the media library and a shared folder's list) reads the file index, and
 * the index only knows folders that were opened or indexed before. The page says so, and offers to index
 * the subfolders in place.
 */
describe("IndexCoverageNotice", () => {
  beforeEach(() => { reindex.mockReset(); });

  it("says the results come from the index and may be partial", () => {
    renderWithI18n(<IndexCoverageNotice nodeId="node_1" path="docs" />, { locale: "en" });
    expect(screen.getByText(/Filename search reads the file index/)).toHaveTextContent("results may be partial");
    expect(screen.getByRole("button", { name: "Index subfolders now" })).toBeEnabled();
  });

  it("indexes the folder it was given and reports a complete run", async () => {
    const user = userEvent.setup();
    const onIndexed = vi.fn();
    reindex.mockResolvedValueOnce({ ok: true, directories: 14, created: 230, updated: 0, deleted: 0, partial: false, reasons: [], errorCount: 0 });
    renderWithI18n(<IndexCoverageNotice nodeId="node_1" path="docs" onIndexed={onIndexed} />, { locale: "en" });

    await user.click(screen.getByRole("button", { name: "Index subfolders now" }));

    expect(reindex).toHaveBeenCalledWith("/api/files/reindex", { nodeId: "node_1", path: "docs" }, { expectedTeamId: null });
    expect(await screen.findByText("Index complete: 14 folders scanned, 230 new entries.")).toBeInTheDocument();
    expect(onIndexed).toHaveBeenCalledTimes(1);
  });

  it("says the index may still be partial when the run stopped at its limit", async () => {
    const user = userEvent.setup();
    reindex.mockResolvedValueOnce({ ok: true, directories: 1000, created: 5000, updated: 0, deleted: 0, partial: true, reasons: ["directoryLimit"], errorCount: 0 });
    renderWithI18n(<IndexCoverageNotice />, { locale: "en" });

    // Without a node every readable node is indexed.
    expect(screen.getByText(/folders on your storage nodes/)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Index subfolders now" }));

    expect(reindex).toHaveBeenCalledWith("/api/files/reindex", { nodeId: undefined, path: undefined }, { expectedTeamId: null });
    expect(await screen.findByText(/the time or folder limit was reached after 1000 folders/)).toHaveTextContent("Open a narrower folder");
    expect(screen.queryByText(/Index complete/)).not.toBeInTheDocument();
  });

  it("directs a depth-limited walk to a deeper folder instead of repeating from the same root", async () => {
    reindex.mockResolvedValueOnce({ ok: true, directories: 17, created: 0, updated: 0, deleted: 0, partial: true, reasons: ["depthLimit"], errorCount: 0 });
    renderWithI18n(<IndexCoverageNotice nodeId="n" path="photos" />, { locale: "en" });
    await userEvent.click(screen.getByRole("button", { name: "Index subfolders now" }));
    expect(await screen.findByText(/depth limit was reached/)).toHaveTextContent("Open a deeper folder and index its subfolders there");
  });

  it("names the folders that could not be read, with the first reason", async () => {
    const user = userEvent.setup();
    reindex.mockResolvedValueOnce({
      ok: true, directories: 8, created: 3, updated: 0, deleted: 0, partial: true, reasons: ["errors"], errorCount: 2,
      firstError: "Reading archive failed: permission denied",
    });
    renderWithI18n(<IndexCoverageNotice nodeId="node_1" />, { locale: "en" });

    await user.click(screen.getByRole("button", { name: "Index subfolders now" }));

    expect(await screen.findByText(/8 folders scanned, 2 could not be read/)).toBeInTheDocument();
    expect(screen.getByText("Reading archive failed: permission denied")).toBeInTheDocument();
  });

  it("shows a refusal and lets the user try again", async () => {
    const user = userEvent.setup();
    reindex.mockResolvedValueOnce({ ok: false, error: "Another operation is active on this storage node" });
    renderWithI18n(<IndexCoverageNotice nodeId="node_1" />, { locale: "en" });

    await user.click(screen.getByRole("button", { name: "Index subfolders now" }));

    expect(await screen.findByText("Another operation is active on this storage node")).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: "Index subfolders now" })).toBeEnabled());
  });
});
