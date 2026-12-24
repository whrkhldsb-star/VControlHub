// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const execFile = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async (importOriginal) => ({ ...(await importOriginal<typeof import("node:child_process")>()), execFile }));

import { ConflictError } from "@/lib/errors";
import { renameLocalExclusive } from "../rename-exclusive";

/** execFile's callback, failing as it does when the program is missing or the rename itself fails. */
const failWith = (failure: Record<string, unknown>) =>
  execFile.mockImplementationOnce((_file: string, _args: string[], _options: unknown, callback: (error: Error) => void) =>
    callback(Object.assign(new Error("Command failed"), failure)));

describe("an exclusive local rename", () => {
  beforeEach(() => execFile.mockReset());

  it("reports a missing python3 or powershell.exe as itself, not as a target that already exists", async () => {
    failWith({ code: "ENOENT", syscall: "spawn python3" });
    const failure = await renameLocalExclusive("/srv/files/a", "/srv/files/b").catch((error: unknown) => error);
    expect(failure).not.toBeInstanceOf(ConflictError);
    expect(failure).toMatchObject({ code: "ENOENT", syscall: "spawn python3" });
  });

  it("reports a target that already exists as a conflict", async () => {
    failWith({ code: 1, stderr: "FileExistsError: [Errno 17] File exists" });
    await expect(renameLocalExclusive("/srv/files/a", "/srv/files/b")).rejects.toBeInstanceOf(ConflictError);
  });
});
