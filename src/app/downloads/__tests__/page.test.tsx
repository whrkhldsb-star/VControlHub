import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { requirePagePermissionMock } = vi.hoisted(() => ({
  requirePagePermissionMock: vi.fn(async () => ({
    userId: "u1",
    username: "operator",
    roles: ["operator"],
    permissions: ["storage:read", "storage:write"],
    currentTeamId: "team-a",
    mustChangePassword: false,
  })),
}));

vi.mock("@/lib/auth/page-guard", () => ({
  requirePagePermission: requirePagePermissionMock,
}));

vi.mock("@/lib/auth/authorization", () => ({
  sessionHasPermission: vi.fn((session, permission: string) => {
    if (permission === "team:manage") return false;
    return session.permissions.includes(permission);
  }),
}));

vi.mock("../downloads-client", () => ({
  DownloadsClient: vi.fn(({ servers }: { servers: Array<{ name: string; accessStatusLabel?: string }> }) => (
    <div data-testid="downloads-client">{servers.map((server) => `${server.name}:${server.accessStatusLabel}`).join(", ")}</div>
  )),
}));

vi.mock("@/lib/db", () => ({
  prisma: {
    storageNode: { findMany: vi.fn(async () => [{ id: "node1" }]) },
    userStorageAccess: { findMany: vi.fn(async () => []) },
    server: {
      findMany: vi.fn(async () => [
        {
          id: "srv1", teamId: "team-a", managementMode: "DIRECT", agentFileShares: [],
          name: "下载 VPS",
          host: "203.0.113.20",
          storageNode: { id: "node1", teamId: "team-a", name: "Downloads", basePath: "/data/downloads", driver: "SFTP", host: "203.0.113.20", port: 22, directAccessMode: "DIRECT", publicBaseUrl: "https://files.example.com", directAccessExpiresSeconds: 300 },
        },
      ]),
    },
  },
}));

import { prisma } from "@/lib/db";
import DownloadsPage from "../page";

const serverFindManyMock = vi.mocked(prisma.server.findMany);

describe("DownloadsPage", () => {
  beforeEach(() => {
    serverFindManyMock.mockClear();
    requirePagePermissionMock.mockClear();
  });

  it("[U5-16] describes the page to a reader by the downloads it can look up, not by a URL box it lacks", async () => {
    requirePagePermissionMock.mockResolvedValueOnce({
      userId: "u2", username: "viewer", roles: ["viewer"], permissions: ["storage:read"], currentTeamId: "team-a", mustChangePassword: false,
    });
    render(await DownloadsPage({ searchParams: Promise.resolve({ taskId: ["one&two", "other"] }) }));
    expect(requirePagePermissionMock).toHaveBeenCalledWith("storage:read", { redirectTo: "/downloads?taskId=one%26two" });
    expect(screen.getByText("查看本客户的远程下载任务：来源、目标服务器上的保存路径和进度")).toBeInTheDocument();
    expect(screen.queryByText(/输入 URL 或磁力链接/)).not.toBeInTheDocument();
  });

  it("hydrates only download-capable VPS targets within team scope", async () => {
    render(await DownloadsPage({}));

    expect(requirePagePermissionMock).toHaveBeenCalledWith("storage:read", { redirectTo: "/downloads" });
    expect(screen.getByTestId("downloads-client")).toHaveTextContent("下载 VPS:当前：直连");
    // Strict `serverTeamWhere`: a null-team server is quarantined legacy data,
    // never a shared download target.
    expect(serverFindManyMock).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        AND: [
          { AND: [
            { teamId: "team-a" },
            expect.objectContaining({ team: { deletedAt: null }, OR: expect.any(Array) }),
          ] },
          {
            enabled: true,
            AND: [{ OR: [{ storageNode: { isNot: null } }, { managementMode: "AGENT", agentFileShares: { some: {} } }] }],
            OR: [{ sshKeyId: { not: null } }, { password: { not: null } }, { managementMode: "AGENT" }],
          },
        ],
      },
      orderBy: [{ name: "asc" }, { id: "asc" }],
      take: 200,
      select: expect.objectContaining({
        id: true,
        name: true,
        host: true,
        teamId: true,
        storageNode: { select: { id: true, teamId: true, name: true, basePath: true, driver: true, host: true, port: true, directAccessMode: true, publicBaseUrl: true, directAccessExpiresSeconds: true } },
      }),
    }));
  });
});
