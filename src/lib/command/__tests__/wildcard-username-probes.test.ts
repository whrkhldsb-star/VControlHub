import { rmSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { classifyCommandRisk } from "@/lib/command/risk-classifier";
import { commandMentionsSensitivePath } from "@/lib/command/sensitive-paths";
const roots: string[] = [];

afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("Round 5 Opus Convergence Gate fixes", () => {
  beforeEach(() => {
    vi.resetAllMocks();
  });

  it("P2-1: catches wildcarded Windows usernames, collapsed .., and .kube/.docker/.azure/gcloud probes", () => {
    for (const cmd of [
      String.raw`Get-Content C:\Users\Administrato?\*\credentials`,
      String.raw`Get-Content C:\Users\Administrato?\AppData\Roaming\Microsoft\Windows\PowerShell\PSReadLine\*`,
      String.raw`Get-Content C:\Users\Administrator\.ssh\..\*\credentials`,
      String.raw`Get-Content C:\Users\Administrator\*\config`,
      String.raw`Get-Content C:\Users\Administrator\*\config.json`,
      String.raw`Get-Content C:\Users\Administrator\AppData\*\gcloud\*`,
      String.raw`Get-Content C:\Users\Administrator\*\credentials`,
    ]) {
      expect(commandMentionsSensitivePath(cmd, "WINDOWS"), cmd).toBe(true);
      expect(classifyCommandRisk(cmd, "WINDOWS").level, cmd).toBe("high");
    }
    expect(classifyCommandRisk(String.raw`Get-ChildItem C:\Users\bob\Documents\*`, "WINDOWS").level).toBe("low");
  });
});
