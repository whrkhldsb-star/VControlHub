import { describe, expect, it } from "vitest";
import contract from "../../../../agent-files/internal/control/testdata/poll-v1.json";
import { AGENT_JOB_HEARTBEAT_MS, AGENT_OUTPUT_LIMIT } from "../agent/constants";
import { buildAgentPowerShell } from "../agent/powershell";
import { buildAgentPython } from "../agent/python";

describe("Agent v1 control defaults", () => {
  it("allows each installed Agent time to renew the hub's lease", () => {
    expect(AGENT_JOB_HEARTBEAT_MS).toBe(contract.leaseSeconds * 1000);
    expect(contract.renewalSeconds).toBeLessThan(contract.leaseSeconds);
    expect(AGENT_OUTPUT_LIMIT).toBe(contract.stdoutBytes);
  });

  it.each([
    ["Linux", () => buildAgentPython("https://hub.example", "vca_fixture")],
    ["Windows", () => buildAgentPowerShell("https://hub.example")],
  ] as const)("ships the %s Agent with the native renewal and output limits", (_, build) => {
    const script = build();
    expect(Number(script.match(/^\$?HEARTBEAT_SECONDS\s*=\s*(\d+)\s*$/m)?.[1])).toBe(contract.renewalSeconds);
    expect(Number(script.match(/^\$?OUTPUT_LIMIT\s*=\s*(\d+)\s*$/m)?.[1])).toBe(contract.stdoutBytes);
    expect(Number(script.match(/^\$?ERROR_LIMIT\s*=\s*(\d+)\s*$/m)?.[1])).toBe(contract.stderrBytes);
  });
});
