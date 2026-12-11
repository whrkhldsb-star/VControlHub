import { beforeEach, describe, expect, it, vi } from "vitest";

import { classifyCommandRisk } from "@/lib/command/risk-classifier";
import { commandMentionsSensitivePath } from "@/lib/command/sensitive-paths";
import { __clearDingTalkReplayCacheForTest } from "@/lib/itsm/service-inbound";

describe("Round 3B: Tri-model adversarial fixes", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    __clearDingTalkReplayCacheForTest();
  });

  it("P1 #3: classifies mutating Windows network/remote commands as high while keeping read-only forms low", () => {
    for (const cmd of [
      "ipconfig /release",
      "ipconfig /release6",
      "ipconfig /renew",
      "ipconfig /flushdns",
      "ipconfig.exe /registerdns",
      "ipconfig /setclassid Ethernet foo",
      "systeminfo /s 10.0.0.5",
      "tasklist /s 10.0.0.5 /u admin /p secret",
      "hostname extra-arg",
    ]) {
      const res = classifyCommandRisk(cmd, "WINDOWS");
      expect(res.level, `expected high for: ${cmd}`).toBe("high");
    }

    for (const cmd of [
      "ipconfig",
      "ipconfig /all",
      "ipconfig /displaydns",
      "ipconfig /showclassid Ethernet",
      "ipconfig /allcompartments /all",
      "hostname",
      "ver",
      "systeminfo",
      "tasklist /svc",
      "Get-Service",
    ]) {
      const res = classifyCommandRisk(cmd, "WINDOWS");
      expect(res.level, `expected low for: ${cmd}`).toBe("low");
    }
  });

  it("P2 #3: does not mistake benign filenames like notes.envelope for .env while still catching real .env files", () => {
    expect(commandMentionsSensitivePath("cat 'notes.envelope'", "LINUX")).toBe(false);
    expect(commandMentionsSensitivePath("cat /tmp/my.envelope.txt", "LINUX")).toBe(false);
    expect(commandMentionsSensitivePath("cat(.env.production)", "LINUX")).toBe(true);
    expect(commandMentionsSensitivePath("docker run --env-file=.env alpine", "LINUX")).toBe(true);
    expect(commandMentionsSensitivePath("cat app.env", "LINUX")).toBe(true);
  });
});
