import { expect, it, vi } from "vitest";
import type { TeamSession } from "@/lib/auth/team-scope";

const findMany = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db", () => ({ prisma: { server: { findMany } } }));

const { listDownloadDestinations } = await import("../destinations");

it("[P3-9] names the server's own SSH port in a relayed download's description, when its drive names none", async () => {
  findMany.mockResolvedValueOnce([{
    id: "srv", teamId: null, name: "stand-in", host: "127.0.0.1", port: 43022, managementMode: "SSH", agentFileShares: [],
    storageNode: { id: "node", name: "stand-in SFTP", basePath: "/data", driver: "SFTP", host: null, port: null, teamId: null,
      directAccessMode: "DISABLED", publicBaseUrl: null, directAccessExpiresSeconds: null },
  }]);
  const session = { userId: "u", roles: ["admin"], currentTeamId: null, permissions: ["storage:manage-node"] } as unknown as TeamSession;
  const [destination] = await listDownloadDestinations(session, null, "en");
  expect(destination!.accessDescription).toContain("127.0.0.1:43022");
  expect(destination!.accessDescription).not.toContain(":22)");
});
