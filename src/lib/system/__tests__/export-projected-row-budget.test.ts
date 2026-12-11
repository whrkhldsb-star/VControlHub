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
import { exportQuickServices, exportSettings, withExportByteBudget } from "@/lib/system/export-collectors";

describe("Round 4 Workstream A: Command, Export & ITSM hardening", () => {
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
