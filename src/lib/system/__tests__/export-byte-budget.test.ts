import { beforeEach, describe, expect, it, vi } from "vitest";
import { __clearDingTalkReplayCacheForTest } from "@/lib/itsm/service-inbound";
import { ExportTooLargeError, exportRoles, withExportByteBudget } from "@/lib/system/export-collectors";

describe("Round 3B: Tri-model adversarial fixes", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    __clearDingTalkReplayCacheForTest();
  });

  it("P2 #10: aborts paginated system export as soon as cumulative bytes exceed budget", async () => {
    let fetchCalls = 0;
    const fakeDb = {
      role: {
        findMany: vi.fn(async () => {
          fetchCalls += 1;
          return Array.from({ length: 500 }, (_, i) => ({
            id: `p-${fetchCalls}-${i}`,
            key: `role:${fetchCalls}:${i}`,
            name: "X".repeat(64),
            description: "Y".repeat(64),
          }));
        }),
      },
    };
    await expect(
      withExportByteBudget(1024, () => exportRoles(fakeDb as never)),
    ).rejects.toBeInstanceOf(ExportTooLargeError);
    expect(fetchCalls).toBe(1);
  });
});
