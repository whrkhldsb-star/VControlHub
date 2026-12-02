/**
 * Round 4 Workstream A (Gemini Coordinator) regression tests:
 * - P1 #4: Truncated PEM private keys redacted through EOF in linear time
 * - Opus P2 #2/#3/#4 + Astra P2 #6: sensitive-paths.ts (.env variants, Linux HEAD~1,
 *   Windows concrete-user wildcards, full policy glob intersection for *.pfx/*.kdbx/etc.)
 * - Astra P2 #5: positive local allowlist for Windows systeminfo/tasklist
 * - Astra P2 #7: export byte budget charges mapped standard-mode rows, not omitted secrets
 * - Astra P2 #13: ITSM mutations lock live customer inside transaction (reject nonexistent/archived)
 */
import { describe, expect, it, vi } from "vitest";

import { maskSecretsOnly } from "@/lib/command/output-masker";
import { classifyCommandRisk } from "@/lib/command/risk-classifier";
import { commandMentionsSensitivePath } from "@/lib/command/sensitive-paths";
import { exportQuickServices, exportSettings, withExportByteBudget } from "@/lib/system/export-collectors";

describe("Round 4 Workstream A: Command, Export & ITSM hardening", () => {
  it("P1 #4: redacts truncated PEM private keys whose footer was cut off before masking", () => {
    const truncated = "prefix\n-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ";
    const masked = maskSecretsOnly(truncated);
    expect(masked).toBe("prefix\n[REDACTED PRIVATE KEY]");
    expect(masked).not.toContain("b3BlbnNza");
  });

  it("Opus P2 #2: catches .env~, prod.env.local, app.env.bak, and .envrc without false-positiving notes.envelope", () => {
    for (const cmd of [
      "cat /opt/app/.env~",
      "cat .env~",
      "cat prod.env.local",
      "cat app.env.bak",
      "cat .envrc",
    ]) {
      expect(commandMentionsSensitivePath(cmd, "LINUX"), cmd).toBe(true);
      expect(classifyCommandRisk(cmd, "LINUX").level, cmd).toBe("high");
    }
    expect(commandMentionsSensitivePath("type app.env.bak", "WINDOWS")).toBe(true);
    expect(classifyCommandRisk("type app.env.bak", "WINDOWS").level).toBe("high");

    expect(commandMentionsSensitivePath("cat 'notes.envelope'", "LINUX")).toBe(false);
    expect(classifyCommandRisk("cat 'notes.envelope'", "LINUX").level).toBe("low");
  });

  it("Opus P2 #3: does not flag Linux HEAD~1 / backup~1 as Windows 8.3 short names while still flagging Windows 8.3", () => {
    for (const cmd of ["git diff HEAD~1", "git show HEAD~2", "ls backup~1"]) {
      expect(commandMentionsSensitivePath(cmd, "LINUX"), cmd).toBe(false);
      expect(classifyCommandRisk(cmd, "LINUX").level, cmd).toBe("low");
    }
    expect(commandMentionsSensitivePath(String.raw`Get-Content C:\PROGRA~3\vcontrolhub\agent.json`, "WINDOWS")).toBe(true);
    expect(classifyCommandRisk(String.raw`Get-Content C:\PROGRA~3\vcontrolhub\agent.json`, "WINDOWS").level).toBe("high");
  });

  it("Opus P2 #4: catches Windows wildcards under real usernames while leaving ordinary Documents reads low", () => {
    for (const cmd of [
      String.raw`Get-Content C:\Users\Administrator\*\credentials`,
      String.raw`Get-Content C:\Users\Administrator\AppData\Roaming\Microsoft\Windows\PowerShell\PSReadLine\*`,
    ]) {
      expect(commandMentionsSensitivePath(cmd, "WINDOWS"), cmd).toBe(true);
      expect(classifyCommandRisk(cmd, "WINDOWS").level, cmd).toBe("high");
    }
    expect(commandMentionsSensitivePath(String.raw`Get-Content C:\Users\Administrator\Documents\*.txt`, "WINDOWS")).toBe(false);
    expect(classifyCommandRisk(String.raw`Get-Content C:\Users\Administrator\Documents\*.txt`, "WINDOWS").level).toBe("low");
  });

  it("Astra P2 #6: intersects filename globs against full protected policy (*.pfx, *.kdbx, *.p12, *.jks, *.rdp) without flagging *.json", () => {
    for (const cmd of [
      "cat /opt/certs/client.pf?",
      "cat /opt/certs/*.kdb?",
      "cat /opt/certs/*.p1[0-9]",
      "cat /opt/certs/*.jk?",
      "cat /opt/certs/*.rd?",
    ]) {
      expect(commandMentionsSensitivePath(cmd, "LINUX"), cmd).toBe(true);
      expect(classifyCommandRisk(cmd, "LINUX").level, cmd).toBe("high");
    }
    expect(commandMentionsSensitivePath("cat /opt/app/*.json", "LINUX")).toBe(false);
    expect(commandMentionsSensitivePath("cat /var/log/*.log", "LINUX")).toBe(false);
  });

  it("Astra P2 #5: rejects quoted/escaped Windows remote flags on systeminfo/tasklist while allowing local read-only forms", () => {
    for (const cmd of [
      'systeminfo "/s" 10.0.0.5',
      "tasklist '/s' 10.0.0.5",
      "systeminfo ^/s 10.0.0.5",
      'ipconfig "/release"',
      "systeminfo /unknown",
      "tasklist /u admin",
    ]) {
      expect(classifyCommandRisk(cmd, "WINDOWS").level, cmd).toBe("high");
    }
    for (const cmd of [
      "systeminfo",
      "systeminfo /fo list",
      "systeminfo /fo csv /nh",
      "tasklist",
      "tasklist /svc",
      'tasklist /fi "IMAGENAME eq node.exe" /fo table',
    ]) {
      expect(classifyCommandRisk(cmd, "WINDOWS").level, cmd).toBe("low");
    }
  });

  it("Astra P2 #7: standard-mode export budget counts projected rows so huge omitted secrets do not trigger false 413", async () => {
    const hugeSecret = "S".repeat(8192);
    const fakeDb = {
      quickService: {
        findMany: vi.fn(async () => [
          {
            id: "qs-1",
            slug: "redis",
            name: "Redis",
            category: "db",
            icon: "db",
            description: "Cache",
            image: "redis:7",
            port: 6379,
            path: "/qs/redis",
            internalPort: 6379,
            extraPortsJson: "[]",
            command: null,
            envJson: JSON.stringify({ SECRET: hugeSecret }),
            volumesJson: JSON.stringify([{ host: hugeSecret }]),
            status: "RUNNING",
            createdAt: new Date("2026-01-01T00:00:00Z"),
            instanceKey: "hub-host",
            serverId: null,
          },
        ]),
      },
      setting: {
        findMany: vi.fn(async () => [
          { key: "smtp.pass", value: hugeSecret },
          { key: "platform.name", value: "VControlHub" },
        ]),
      },
    };
    const [qs, settings] = await withExportByteBudget(2048, async () => [
      await exportQuickServices("standard", "global", null, fakeDb as never),
      await exportSettings("standard", "global", fakeDb as never),
    ]);
    expect(qs).toHaveLength(1);
    expect(settings).toHaveLength(2);
  });
});
