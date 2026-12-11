import { redirect } from "next/navigation";
import { expect, it, vi } from "vitest";
import { ForbiddenError } from "@/lib/errors";
import { requirePermission } from "@/lib/auth/authorization";
import { createFolderAction, renameFileEntryAction } from "../actions-directories";
import { deleteFileEntryAction, emptyRecycleBinAction, permanentDeleteFileEntryAction, restoreFileEntryAction } from "../actions-file-entries";
import { checkStorageNodeHealthAction, createStorageNodeAction, updateStorageNodeAction, deleteStorageNodeAction } from "../actions-nodes";
import { moveFileAction } from "../../files/move-file-action";
import { reindexFolderAction } from "../../files/reindex-folder-action";

vi.mock("@/lib/auth/authorization", () => ({ requirePermission: vi.fn() }));
const write = vi.hoisted(() => vi.fn(() => { throw new Error("unexpected database access"); }));
vi.mock("@/lib/db", () => ({ prisma: new Proxy({}, { get: write }) }));

const actions = [createFolderAction, renameFileEntryAction, deleteFileEntryAction, restoreFileEntryAction, permanentDeleteFileEntryAction,
  createStorageNodeAction, updateStorageNodeAction, deleteStorageNodeAction, moveFileAction];
it("returns each action's declared failure state when access was revoked", async () => {
  vi.mocked(requirePermission).mockRejectedValue(new ForbiddenError("Permission revoked"));
  const expected = { error: "Permission revoked" };
  for (const action of actions) expect(await action(null, new FormData())).toEqual(expected);
  expect(await checkStorageNodeHealthAction("node")).toEqual(expected);
  expect(await reindexFolderAction({ nodeId: "node" })).toEqual({ ...expected, ok: false });
  expect(await emptyRecycleBinAction(null, new FormData())).toEqual({ ...expected, deleted: 0, failed: 0, failures: [], cursor: null });
  expect(write).not.toHaveBeenCalled();
});
it("propagates the login redirect and unexpected authorization failures", async () => {
  vi.mocked(requirePermission).mockImplementation(async () => redirect("/login"));
  await expect(moveFileAction(null, new FormData())).rejects.toMatchObject({ digest: expect.stringContaining("NEXT_REDIRECT") });
  const unexpected = new Error("Could not read session");
  vi.mocked(requirePermission).mockRejectedValue(unexpected);
  await expect(reindexFolderAction({})).rejects.toBe(unexpected);
});
