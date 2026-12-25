import { describe, expect, it } from "vitest";

import { WORKER_DESCRIPTIONS } from "@/lib/workers/definitions";
import { computeLeaseMs } from "../lease";

describe("worker leases", () => {
  it("a worker claims its jobs under the lease of its description", () => {
    expect(computeLeaseMs("backup")).toBe(30_000);
    expect(computeLeaseMs("alert-evaluation")).toBe(60_000);
    expect(computeLeaseMs("file-operations")).toBe(120_000);
    expect(computeLeaseMs("download-execution")).toBe(150 * 60_000);
  });

  // Shorter, and a long job is taken over while it still runs; longer, and a stuck one holds its slot for hours.
  it("gives every worker a lease between thirty seconds and six hours", () => {
    const leases = WORKER_DESCRIPTIONS.flatMap((worker) => worker.leaseMs === undefined ? [] : [worker.leaseMs]);
    expect(leases.length).toBeGreaterThan(15);
    for (const lease of leases) {
      expect(lease).toBeGreaterThanOrEqual(30_000);
      expect(lease).toBeLessThanOrEqual(6 * 60 * 60_000);
    }
  });
});
