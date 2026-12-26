import { beforeEach, expect, it, vi } from "vitest";

import type { SessionPayload } from "@/lib/auth/session";
const state = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: "127.0.0.1:15430" }) }));
vi.mock("@/lib/quick-service/service", () => ({ listQuickServices: state.list }));

import { loadSidebarServices } from "../sidebar-loader";
import { mayUseHubHostDocker } from "@/lib/docker/hub-host-access";

beforeEach(() => { vi.clearAllMocks(); });
const actor: SessionPayload = { userId: "tenant-user", username: "tenant", roles: [],
  permissions: ["docker:manage"], currentTeamId: "team", mustChangePassword: false };

it("hides hub services from a tenant operator rejected by the Docker API guard", async () => {
  expect(mayUseHubHostDocker(actor)).toBe(false);
  state.list.mockResolvedValue([{ slug: "audit-admin-app", name: "Private hub app", icon: "server", status: "running", port: 15490, path: "/private" }]);
  const services = await loadSidebarServices(actor);
  expect(state.list).not.toHaveBeenCalled();
  expect(services).toEqual([]);
});

it("loads hub services for a platform administrator", async () => {
  state.list.mockResolvedValue([{ slug: "private-app", name: "Hub app", status: "running", port: 15490, path: "/private" }]);
  const services = await loadSidebarServices({ ...actor, roles: ["admin"] });
  expect(state.list).toHaveBeenCalledOnce();
  expect(services).toEqual([expect.objectContaining({ name: "Hub app" })]);
});
