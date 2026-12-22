import { describe, expect, it } from "vitest";

import { classifyCommandRisk } from "@/lib/command/risk-classifier";
import { commandMentionsSensitivePath } from "@/lib/command/sensitive-paths";

describe("Windows tools with a changing or remote form, and names that only look like .env", () => {
  it("rates only the local, read-only forms as reads", () => {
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
      expect(res.level, `expected medium for: ${cmd}`).toBe("medium");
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

  it("does not mistake benign filenames like notes.envelope for .env while still catching real .env files", () => {
    expect(commandMentionsSensitivePath("cat 'notes.envelope'", "LINUX")).toBe(false);
    expect(commandMentionsSensitivePath("cat /tmp/my.envelope.txt", "LINUX")).toBe(false);
    expect(commandMentionsSensitivePath("cat(.env.production)", "LINUX")).toBe(true);
    expect(commandMentionsSensitivePath("docker run --env-file=.env alpine", "LINUX")).toBe(true);
    expect(commandMentionsSensitivePath("cat app.env", "LINUX")).toBe(true);
  });
});
