// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";
import { listOperationTaskResult, type OperationTaskSessionScope } from "../service";

const prisma = vi.hoisted(() => ({
  job: { findMany: vi.fn(async () => []), groupBy: vi.fn(async () => []) },
  commandRequest: { findMany: vi.fn(async () => []), groupBy: vi.fn(async () => []) },
  deploymentRun: { findMany: vi.fn(async () => []), count: vi.fn(async () => 0) },
}));

vi.mock("@/lib/db", () => ({ prisma }));
vi.mock("@/lib/settings/runtime", () => ({ getOperationTaskListLimit: async () => 100 }));

beforeEach(() => vi.clearAllMocks());

it.each([true, false])("excludes deployment commands from both list and counts only with deploy:read (%s)", async (canReadDeployments) => {
  const session: OperationTaskSessionScope = {
    userId: "user-1",
    currentTeamId: "team-1",
    roles: [],
    permissions: canReadDeployments ? ["task:read", "command:read", "deploy:read"] : ["task:read", "command:read"],
  };
  await listOperationTaskResult({}, session);

  const owner = { AND: [{ teamId: "team-1" }, { requesterId: "user-1" }] };
  const where = canReadDeployments ? { AND: [owner, { deploymentRuns: { none: {} } }] } : owner;
  expect(prisma.commandRequest.findMany).toHaveBeenCalledWith(expect.objectContaining({ where }));
  expect(prisma.commandRequest.groupBy).toHaveBeenCalledWith(expect.objectContaining({ where }));
  expect(prisma.deploymentRun.findMany).toHaveBeenCalledTimes(canReadDeployments ? 1 : 0);
  expect(prisma.deploymentRun.count).toHaveBeenCalledTimes(canReadDeployments ? 4 : 0);
});
