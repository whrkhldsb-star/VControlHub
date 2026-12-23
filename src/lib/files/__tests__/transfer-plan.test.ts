import { describe, expect, it, vi } from "vitest";
import { storageDriverCapabilities, sftpAgentCapabilities } from "@/lib/storage/drivers/capabilities";
import { moveAfterCopy, transferLockOrder, transferMatches, transferStaging } from "../transfer-plan";

const MB = 1024 * 1024;
const staging = (source: keyof typeof storageDriverCapabilities | "agent", target: keyof typeof storageDriverCapabilities | "agent", size: number, freeBytes: number | null) =>
  transferStaging({
    source: source === "agent" ? sftpAgentCapabilities : storageDriverCapabilities[source],
    target: target === "agent" ? sftpAgentCapabilities : storageDriverCapabilities[target],
    size, freeBytes, reserveBytes: 100 * MB, boundedBytes: 6_000_000,
  });

describe("the plan of a copy to another node", () => {
  it("locks two nodes in one order whichever way the files go", () => {
    const a = { nodeId: "node-a", path: "docs" };
    const b = { nodeId: "node-b", path: "inbox" };
    expect(transferLockOrder(a, b)).toEqual([a, b]);
    expect(transferLockOrder(b, a)).toEqual([a, b]);
  });

  it("writes beside the destination on a node of the platform's own disk, checking that disk's room", () => {
    expect(staging("SFTP", "LOCAL", 50 * MB, 60 * MB)).toEqual({ at: "beside-target" });
    expect(staging("SFTP", "LOCAL", 50 * MB, 10 * MB)).toEqual({ refused: "target-space", limitBytes: 10 * MB });
  });

  it("passes through the platform's temporary folder for a remote node only when it has room beyond its reserve", () => {
    expect(staging("LOCAL", "SFTP", 50 * MB, 200 * MB)).toEqual({ at: "platform", reserveBytes: 100 * MB });
    expect(staging("WEBDAV", "AGENT", 50 * MB, 120 * MB)).toEqual({ refused: "platform-space", limitBytes: 20 * MB });
    expect(staging("LOCAL", "WEBDAV", 1, null)).toMatchObject({ refused: "platform-space" });
  });

  it("refuses a file a command Agent cannot carry in one payload, on either end", () => {
    expect(staging("agent", "LOCAL", 7_000_000, 1e12)).toEqual({ refused: "source-bounded", limitBytes: 6_000_000 });
    expect(staging("LOCAL", "agent", 7_000_000, 1e12)).toEqual({ refused: "target-bounded", limitBytes: 6_000_000 });
    expect(staging("agent", "agent", 5_000_000, 1e12)).toEqual({ at: "platform", reserveBytes: 100 * MB });
  });

  it("counts a written file as arrived only with the source's size, and its checksum where the index knows one", () => {
    expect(transferMatches({ size: 5 }, { size: 5, checksum: "abc" })).toBe(true);
    expect(transferMatches({ size: 5, checksum: null }, { size: 4, checksum: "abc" })).toBe(false);
    expect(transferMatches({ size: 5, checksum: "abc" }, { size: 5, checksum: "abd" })).toBe(false);
    expect(transferMatches({ size: 5, checksum: "abc" }, { size: 5, checksum: "abc" })).toBe(true);
  });
});

describe("a move to another node: compare, then recycle the source", () => {
  it("recycles only after every item arrived and was compared", async () => {
    const order: string[] = [];
    const outcome = await moveAfterCopy(async arrival => {
      order.push("copy");
      await Promise.resolve();
      arrival.arrived = 3;
      order.push("compared");
    }, async () => {
      order.push("recycle");
      return "in the bin";
    }, 3);
    expect(order).toEqual(["copy", "compared", "recycle"]);
    expect(outcome).toEqual({ recycled: "in the bin", arrival: { arrived: 3, total: 3 } });
  });

  it("keeps the source whole when the copy stops, and says how much arrived", async () => {
    const recycle = vi.fn();
    const failure = new Error("connection reset");
    const outcome = await moveAfterCopy(async arrival => {
      arrival.arrived = 2;
      throw failure;
    }, recycle, 5);
    expect(recycle).not.toHaveBeenCalled();
    expect(outcome).toEqual({ kept: true, arrival: { arrived: 2, total: 5 }, error: failure });
  });

  it("keeps the source when fewer items arrived than were planned, even without an error", async () => {
    const recycle = vi.fn();
    const outcome = await moveAfterCopy(async arrival => { arrival.arrived = 4; }, recycle, 5);
    expect(recycle).not.toHaveBeenCalled();
    expect(outcome).toMatchObject({ kept: true, arrival: { arrived: 4, total: 5 } });
  });
});
