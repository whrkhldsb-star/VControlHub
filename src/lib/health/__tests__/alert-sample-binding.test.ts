import type { Prisma } from "@prisma/client";
import { expect, it, vi } from "vitest";
import { configurationDigest } from "@/lib/alert/channel-grants";
import { currentDeliveryChannels } from "@/lib/alert/delivery-intent";
import { sampledEndpoint } from "@/lib/monitoring";

it("rejects a health sample after endpoint replacement even if the server ID still exists", async () => {
  const rule = {
    id: "rule", name: "CPU", teamId: "team", enabled: true, metric: "cpu_usage", operator: "gt",
    threshold: 75, durationSeconds: 0, cooldownMinutes: 30, escalationMinutes: 30,
    silenceWindows: [], serverIds: [], excludedServerIds: [], playbookIds: [], onCallUserIds: [], webhookUrl: null, notifyChannels: ["in_app"],
  };
  const db = {
    alertRule: { findFirst: vi.fn().mockResolvedValue(rule) },
    server: { findFirst: vi.fn().mockResolvedValue({ id: "server" }) },
    $queryRaw: vi.fn().mockResolvedValue([]),
  };
  const evaluation = {
    version: configurationDigest(rule),
    sampledAt: new Date(),
    [sampledEndpoint]: {
      teamId: rule.teamId, enabled: true, host: "original.example", port: 22, username: "user",
      hostKeySha256: null, managementMode: "AGENT" as const, agentTokenHash: "original-agent",
    },
  };

  const channels = await currentDeliveryChannels(db as unknown as Prisma.TransactionClient, {
    ruleId: rule.id, serverId: "server", teamId: rule.teamId, metric: rule.metric, evaluation,
  });
  expect(channels).toBeNull();
  expect(db.$queryRaw).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    values: expect.arrayContaining(["server", rule.teamId, "original.example", "original-agent"]),
  }));
  expect(db.server.findFirst).not.toHaveBeenCalled();
  expect(JSON.parse(JSON.stringify(evaluation))).toEqual({
    version: evaluation.version, sampledAt: evaluation.sampledAt.toISOString(),
  });
});
