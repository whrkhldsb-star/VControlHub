import { expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";
import { restrictScanSamples } from "../scan-samples";

const { canRead, list } = vi.hoisted(() => ({ canRead: vi.fn(), list: vi.fn() }));
vi.mock("@/lib/auth/authorization", () => ({ sessionHasPermission: canRead }));
vi.mock("@/lib/db", () => ({ prisma: { server: { findMany: list } } }));

it("checks current inventory scope in one batch and removes samples after read access is revoked", async () => {
  const session = { userId: "user", roles: ["admin"], currentTeamId: "customer" } as SessionPayload;
  const samples = ["visible", "archived"].map((id) => ({
    serverId: id, name: id, sampledAt: new Date().toISOString(), value: 91,
  }));
  const finding = { id: "resource.high-disk", severity: "critical" as const, title: "Disk", body: "", count: 2, samples };
  const logs = [{ findings: [finding] }, { findings: [{ ...finding }] }];
  canRead.mockReturnValue(true);
  list.mockResolvedValue([{ id: "visible" }]);
  await restrictScanSamples(logs, session);
  expect(list).toHaveBeenCalledOnce();
  expect(list).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ teamId: "customer" }) }));
  for (const log of logs) expect(log.findings[0]?.samples).toEqual([samples[0]]);
  canRead.mockReturnValue(false);
  await restrictScanSamples(logs, session);
  expect(list).toHaveBeenCalledOnce();
  expect(finding).toMatchObject({ count: 2, samples: [] });
});
