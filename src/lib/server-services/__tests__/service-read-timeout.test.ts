// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from "vitest";

const run = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/lib/command/direct-channel", () => ({ runDirectServerCommand: run }));

import type { DirectChannelServer } from "@/lib/command/direct-channel";
import { SshCommandTimeoutError } from "@/lib/ssh/client";
import { readFrom } from "../read";

const server = { id: "srv", teamId: null } as DirectChannelServer;
const read = () => readFrom({}, server, "systemctl list-units");

describe("reading a server's services", () => {
  beforeEach(() => run.mockReset());

  it("says time ran out, not that the server cannot be reached, when the program outlives the limit over SSH", async () => {
    run.mockRejectedValueOnce(new SshCommandTimeoutError(20_000));
    await expect(read()).rejects.toMatchObject({ status: 504, details: { reason: "timeout" } });
  });

  it("says time ran out when the Agent stopped the program at the limit", async () => {
    run.mockResolvedValueOnce({ ok: true, transport: "agent", result: { stdout: "", stderr: "Agent command timed out", exitCode: 124 } });
    await expect(read()).rejects.toMatchObject({ status: 504, details: { reason: "timeout" } });
  });

  it("still calls a refused connection unreachable", async () => {
    run.mockRejectedValueOnce(new Error("connect ECONNREFUSED 203.0.113.10:22"));
    await expect(read()).rejects.toMatchObject({ status: 502, details: { reason: "unreachable" } });
  });
});
