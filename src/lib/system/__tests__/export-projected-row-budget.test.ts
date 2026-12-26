import { describe, expect, it, vi } from "vitest";
import { exportQuickServices, exportServers, exportSettings, ExportTooLargeError, withExportByteBudget } from "@/lib/system/export-collectors";

describe("export projected row budget", () => {
  it("charges only the server fields carried by the selected scope", async () => {
    const policyTags = Array.from({ length: 50 }, (_, i) => "platform-policy-tag-" + i);
    const db = {
      server: { findMany: async () => [{ id: "s1", teamId: "t1", createdAt: new Date(), policyTags }] },
    };
    const collect = (scope: "team" | "global") => withExportByteBudget(512, () =>
      exportServers("standard", scope, scope === "team" ? "t1" : null, db as never));

    const [server] = await collect("team");
    expect(server).not.toHaveProperty("policyTags");
    await expect(collect("global")).rejects.toBeInstanceOf(ExportTooLargeError);
  });

  it("standard-mode export budget counts projected rows so huge omitted secrets do not trigger false 413", async () => {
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
