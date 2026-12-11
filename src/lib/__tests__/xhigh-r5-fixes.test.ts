/**
 * Round 5 Opus Convergence Gate regression tests (4 P2 fixes):
 * - P2-1: Windows wildcard user names, `..` collapse, and .kube/.docker/.azure/gcloud probes
 * - P2-2: Caddy /direct repair succeeds unchanged when multiple sites already have both routes
 * - P2-3: Non-disclosing answerWithError tool replies do not poison/hide subsequent approval cards
 * - P2-4: run_playbook stamps playbook.teamId & allows all-customers admin disclosure
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { classifyCommandRisk } from "@/lib/command/risk-classifier";
import { commandMentionsSensitivePath } from "@/lib/command/sensitive-paths";
import { emptyDisclosureDependencies, encodeAssistantDisclosure } from "@/lib/ai/hosted-disclosure";
import { getConversationById } from "@/lib/ai/service-crud";
import type { SessionPayload } from "@/lib/auth/session";

const db = vi.hoisted(() => ({
  aiConversation: { findFirst: vi.fn() },
  aiHostedAction: { findMany: vi.fn() },
  server: { findMany: vi.fn() },
}));

vi.mock("@/lib/db", () => ({ prisma: db }));

const bash = process.platform === "win32"
  ? path.join(process.env.ProgramFiles ?? "C:/Program Files", "Git/bin/bash.exe")
  : "/bin/bash";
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

  it("P2-2: caddyfile_with_direct succeeds unchanged when multiple sites already have /direct and /direct/*", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "vch-r5-caddy-"));
    roots.push(dir);
    const caddy = [
      "a.example.test {",
      "\treverse_proxy /direct 127.0.0.1:31888",
      "\treverse_proxy /direct/* 127.0.0.1:31888",
      "\treverse_proxy 127.0.0.1:3000",
      "}",
      "b.example.test {",
      "\treverse_proxy /direct 127.0.0.1:31888",
      "\treverse_proxy /direct/* 127.0.0.1:31888",
      "\treverse_proxy 127.0.0.1:3000",
      "}",
      "",
    ].join("\n");
    writeFileSync(path.join(dir, "Caddyfile"), caddy);
    const script = readFileSync("deploy/lib/caddy-grace-period.sh", "utf8").replaceAll("\r\n", "\n");
    const res = spawnSync(bash, ["-s", "--", "127.0.0.1:3000"], {
      cwd: dir,
      input: script + '\ncaddyfile_with_direct Caddyfile "$1"\n',
      encoding: "utf8",
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toBe(caddy);

    // Still fails when one of two sites is missing /direct/*.
    const incomplete = caddy.replace("\treverse_proxy /direct/* 127.0.0.1:31888\n", "");
    writeFileSync(path.join(dir, "Caddyfile"), incomplete);
    const fail = spawnSync(bash, ["-s", "--", "127.0.0.1:3000"], {
      cwd: dir,
      input: script + '\ncaddyfile_with_direct Caddyfile "$1"\n',
      encoding: "utf8",
    });
    expect(fail.status).toBe(1);
  });

  it("P2-3: non-disclosing answerWithError tool replies do not hide subsequent approval cards in the same turn", async () => {
    const now = new Date("2026-12-01T00:00:00Z");
    const session: SessionPayload = {
      userId: "u1",
      username: "u1",
      roles: [],
      mustChangePassword: false,
      currentTeamId: "team-1",
      permissions: ["ai:chat", "server:read", "server:ssh", "command:create"],
    };
    const approvalCard = {
      id: "act-approve",
      teamId: "team-1",
      serverId: "srv-1",
      targetServerIds: ["srv-1"],
      requesterId: "u1",
      toolCallId: "call-2",
      actionType: "execute_command",
      params: JSON.stringify({ command: "systemctl restart nginx", serverId: "srv-1" }),
      result: null,
      status: "PENDING_APPROVAL",
      createdAt: now,
    };
    // Neither assistant used protected input: the only intervening result is the non-disclosing error.
    const noSources = encodeAssistantDisclosure(emptyDisclosureDependencies());
    const messages = [
      { id: "m-user", role: "user", content: "restart nginx", reasoningContent: null, toolCalls: "[]", toolCallId: null, imageUrls: "[]", createdAt: now, hostedActions: [] },
      { id: "m-asst-1", role: "assistant", content: "trying", reasoningContent: null, toolCalls: JSON.stringify([{ id: "call-1", type: "function", function: { name: "bad_tool", arguments: "{}" } }]), toolCallId: null, imageUrls: noSources, createdAt: now, hostedActions: [] },
      { id: "m-tool-err", role: "tool", content: JSON.stringify({ success: false, data: null, error: "Unknown tool", nonDisclosing: true }), reasoningContent: null, toolCalls: "[]", toolCallId: "call-1", imageUrls: "[]", createdAt: now, hostedActions: [] },
      { id: "m-asst-2", role: "assistant", content: "Please approve restarting nginx.", reasoningContent: null, toolCalls: JSON.stringify([{ id: "call-2", type: "function", function: { name: "execute_command", arguments: approvalCard.params } }]), toolCallId: null, imageUrls: noSources, createdAt: now, hostedActions: [approvalCard] },
    ];
    db.aiConversation.findFirst.mockResolvedValue({ id: "conv-1", createdAt: now, updatedAt: now, messages: [...messages].reverse() });
    db.aiHostedAction.findMany.mockResolvedValue([]);
    db.server.findMany.mockResolvedValue([{ id: "srv-1", teamId: "team-1" }]);

    const conv = await getConversationById("conv-1", session);
    expect(conv.messages[1]!.content).toBe("trying");
    expect(conv.messages[3]!.content).toBe("Please approve restarting nginx.");
    expect(conv.messages[3]!.hostedActions).toMatchObject([{ id: approvalCard.id, params: approvalCard.params, targetServerIds: ["srv-1"] }]);
  });

  it("P2-4: hosted-service stamps playbook.teamId and chat-orchestrator allows all-customers admin run_playbook disclosure", () => {
    const hostedService = readFileSync("src/lib/ai/hosted-service.ts", "utf8");
    expect(hostedService).toContain("teamId: playbook.teamId ?? null");
    expect(hostedService).toMatch(/playbookProposal\s*\?\s*playbookProposal\.teamId/);

    const orchestrator = readFileSync("src/lib/ai/chat-orchestrator.ts", "utf8");
    expect(orchestrator).toContain("allowsAnyLiveTeamForAction(session, actionType, teamId)");
    expect(orchestrator).toContain('JSON.stringify([anyTeam ? "__any__" : teamId, connect])');
  });
});
