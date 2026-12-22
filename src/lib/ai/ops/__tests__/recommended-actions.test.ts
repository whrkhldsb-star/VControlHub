import { describe, expect, it } from "vitest";

import { buildScan } from "../scan-analysis";
import { AI_OPS_SAFE_AUTONOMOUS_ACTIONS } from "../types";

type Signal = Parameters<typeof buildScan>[1][number];
const signal = (id: string, severity: Signal["severity"]) => ({ id, severity, title: id, body: `${id} happened`, source: "test" }) as Signal;

describe("actions a scan recommends", () => {
  it("asks for no approval of what autonomous mode does by itself, however grave the signal is", () => {
    const { actions, status } = buildScan("recommendation", [signal("server.offline", "critical"), signal("resource.high-disk", "warning"), signal("job.stale-accumulation", "info")]);
    expect(status).toBe("warning");
    expect(actions).toEqual([
      { id: "server.offline.reco", action: "alert.evaluate", risk: "low", requiresApproval: false, reason: "server.offline happened" },
      { id: "resource.high-disk.reco", action: "alert.evaluate", risk: "low", requiresApproval: false, reason: "resource.high-disk happened" },
      { id: "job.stale-accumulation.reco", action: "cache.purge:stale", risk: "low", requiresApproval: false, reason: "job.stale-accumulation happened" },
    ]);
    for (const { action } of actions) expect(AI_OPS_SAFE_AUTONOMOUS_ACTIONS).toContain(action);
  });
});
