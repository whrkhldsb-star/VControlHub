import { describe, expect, it, vi } from "vitest";

import type { CommandBodyViewer } from "../command-title";

vi.mock("@/lib/db", () => ({ prisma: {} }));
const { redactHiddenCommandTitles } = await import("../command-title");

/** A submitted command's record keeps the start of the command: only readers who may read the command see it. */
describe("the start of a command in its audit record", () => {
  const request = { id: "cmd_1", requesterId: "owner", command: "rm -rf /srv/old && echo done" };
  const db = { commandRequest: { findMany: vi.fn(async () => [request]) } } as never;
  const record = {
    actorId: "owner",
    detail: { commandRequestId: "cmd_1", title: "清理旧归档", command: "rm -rf /srv/old && echo done", serverNames: ["web-1"], riskLevel: "high" },
  };
  const viewer = (permissions: string[], userId = "someone"): CommandBodyViewer => ({ userId, roles: [], permissions: permissions as CommandBodyViewer["permissions"] });

  it("[F-14] is shown to an approver and to the person who submitted it", async () => {
    expect(await redactHiddenCommandTitles([record], viewer(["command:read", "command:approve"]), db)).toEqual([record]);
    expect(await redactHiddenCommandTitles([record], viewer(["command:read"], "owner"), db)).toEqual([record]);
  });

  it("[F-14] is withheld from a reader who may not read the command, who still sees who ran it where", async () => {
    const [shown] = await redactHiddenCommandTitles([record], viewer(["audit:read"]), db);
    expect(shown!.detail).toEqual({ commandRequestId: "cmd_1", title: "清理旧归档", serverNames: ["web-1"], riskLevel: "high", commandHidden: true });
    // A title that repeats the command goes with it.
    const [derived] = await redactHiddenCommandTitles([{ ...record, detail: { ...record.detail, title: "rm -rf /srv/old" } }], viewer(["audit:read"]), db);
    expect(derived!.detail).toEqual({ commandRequestId: "cmd_1", serverNames: ["web-1"], riskLevel: "high", commandHidden: true, titleHidden: true });
  });
});
