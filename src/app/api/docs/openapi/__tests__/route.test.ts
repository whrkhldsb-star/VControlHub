import { beforeEach, describe, expect, it, vi } from "vitest";
import routeCatalog from "@/generated/route-catalog.json";
import { listTokenOperations } from "@/lib/openapi/token-operations";

const { requireApiSessionMock } = vi.hoisted(() => ({
  requireApiSessionMock: vi.fn(),
}));

vi.mock("@/lib/auth/api-session", () => ({
  requireApiSession: requireApiSessionMock,

  isSessionPayload: (value: unknown) => Boolean(value),
}));

import { GET } from "../route";

describe("GET /api/docs/openapi", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    requireApiSessionMock.mockResolvedValue({
      userId: "u1",
      username: "admin",
      permissions: ["*"],
    });
  });

  it("documents alternatives, cumulative checks and optional branches from the route catalog", async () => {
    const { paths } = await (await GET(new Request("http://local/api/docs/openapi"))).json();
    const agent = routeCatalog.apiRoutes.find(route => route.path === "/api/servers/[id]/agent");
    expect(agent?.methodPermissionGroups.POST).toEqual([["server:write"]]);
    expect(paths["/servers/{id}/agent"].post["x-vcontrolhub-permission-groups"]).toEqual(agent?.methodPermissionGroups.POST);
    expect(paths["/cost/budgets"].get["x-vcontrolhub-permissions"]).toEqual(["cost:read"]);
    expect(paths["/cost/budgets"].post["x-vcontrolhub-permissions"]).toEqual(["cost:manage"]);
    expect(paths["/tickets/{id}"].post["x-vcontrolhub-permission-groups"]).toEqual([["ticket:create", "ticket:manage", "ticket:read"]]);
    expect(paths["/commands/{id}/tickets"].get["x-vcontrolhub-permission-groups"]).toEqual([["command:read"], ["ticket:read"]]);
    expect(paths["/downloads"].delete["x-vcontrolhub-permissions"]).toEqual(["storage:write"]);
    expect(paths["/backups"].delete["x-vcontrolhub-permissions"]).toEqual(["backup:create"]);
    expect(paths["/backups"].get["x-vcontrolhub-permissions"]).toEqual(["backup:read"]);
    expect(paths["/backups"].get.parameters).toContainEqual(expect.objectContaining({ name: "download", in: "query", required: false, "x-vcontrolhub-permissions": ["backup:restore"] }));
    expect(paths["/share-links"].patch["x-vcontrolhub-permissions"]).toEqual(["share:manage"]);
    expect(paths["/servers/{id}/sftp/upload"].post["x-vcontrolhub-permissions"]).toEqual(["server:ssh"]);
    expect(paths["/servers/{id}/file-proxy"].get.description).toContain("server:ssh ∧ storage:manage-node");
    expect(paths["/storage/nodes"].get.description).toContain("storage:write ∨ storage:read");
    expect(paths["/files/operations"].post.description).toContain("storage:delete ∨ storage:write");
    expect(paths["/itsm/events"].post.requestBody.content["application/json"].schema.required).toEqual(["eventId", "received"]);
    expect(paths["/playbooks"].get.description).not.toContain("playbook:manage");
  });

  it("advertises qualifying read tokens and excludes browser-only and platform-only operations", async () => {
    const { paths } = await (await GET(new Request("http://local/api/docs/openapi"))).json();
    const both = [{ cookieAuth: [] }, { apiTokenAuth: [] }];
    expect(paths["/system/uptime/all"].get.description).toMatch(/Bearer.*read ∨ server:read/);
    expect(paths["/storage/nodes"].get.description).toMatch(/Bearer.*storage:read.*storage:write/);
    expect(paths["/storage/nodes"].get.description).toContain("?operation=write");
    expect(paths["/audit"].get.description).toMatch(/Bearer.*read.*audit:read/);
    expect(paths["/images/upload"].post.description).toMatch(/Bearer.*image:write/);
    expect(paths["/storage/nodes"].post.description).toMatch(/Bearer.*storage:manage-node/);
    expect(paths["/status"].get.description).not.toContain("需要已登录会话");
    for (const path of ["/tickets", "/commands/{id}/tickets", "/storage/nodes", "/downloads", "/servers/{id}/vps-backup/records"]) {
      expect(paths[path].get.security, path).toEqual(both);
    }
    expect(paths["/images/upload"].post.security).toEqual(both);
    expect(paths["/images/{id}/file"].get.security).toEqual([{}, ...both]);
    for (const path of ["/notifications", "/dashboard/analytics", "/servers/operation-targets", "/servers/{id}/sftp/download"]) {
      expect(paths[path].get.security, path).toEqual(both);
    }
    for (const path of ["/backups", "/admin/workers", "/system-health", "/monitoring/stats", "/ai/ops/summary", "/traffic/summary"]) {
      expect(paths[path].get.security, path).toEqual([{ cookieAuth: [] }]);
    }
    expect(paths["/tickets/{id}"].post.security).toEqual(both);
    expect(paths["/files/operations"].post.security).toEqual(both);
    expect(paths["/files/operations"].patch.security).toEqual([{ cookieAuth: [] }]);
    expect(paths["/commands/review"].post.security).toEqual([{ cookieAuth: [] }]);
  });

  it("publishes the same cumulative grants as the token operation list, including secondary read checks", async () => {
    const { paths } = await (await GET(new Request("http://local/api/docs/openapi"))).json();
    const scopes = "x-vcontrolhub-token-scope-groups";
    expect(paths["/tickets/{id}"].post[scopes]).toEqual([["ticket:create", "ticket:manage"]]);
    expect(paths["/downloads"].post[scopes]).toEqual([["storage:write"]]);
    expect(paths["/downloads"].delete[scopes]).toEqual([["storage:write"], ["storage:delete"]]);
    expect(paths["/images/upload/{id}/complete"].post[scopes]).toEqual([["image:write"], ["storage:write"]]);
    expect(paths["/images/publish-from-storage"].post[scopes]).toEqual([["image:write"], ["read", "storage:read"]]);
    expect(paths["/files/operations"].post[scopes]).toEqual([["storage:write", "storage:delete"], ["read", "storage:read", "storage:delete"]]);
    expect(paths["/media"].get[scopes]).toEqual([["read", "storage:read", "media:manage"]]);
    expect(paths["/share-links"].get[scopes]).toEqual([["read", "share:read", "share:manage"]]);
    expect(paths["/media"].post[scopes]).toEqual([["media:manage"], ["read", "storage:read"]]);
    expect(paths["/media/{id}"].patch[scopes]).toEqual([["media:manage"], ["read", "storage:read"]]);
    for (const method of ["post", "patch", "delete"]) {
      expect(paths["/scheduled-tasks"][method][scopes]).toEqual([["command:create"], ["read", "command:read"]]);
    }
    expect(paths["/alert-rules"].put[scopes]).toBeUndefined();
    expect(paths["/servers/{id}/services/log"].get[scopes]).toEqual([["read", "server:read"], ["read", "command:read"]]);
    expect(paths["/docker/containers"].post[scopes]).toEqual([["docker:manage"], ["command:execute"]]);
    expect(paths["/docker/containers"].post["x-vcontrolhub-token-approval-mode"]).toBe("never");
    const hint = "x-vcontrolhub-token-input-hint";
    expect(paths["/commands/preview"].post["x-vcontrolhub-action"]).toEqual({ group: "commands", action: "preview" });
    expect(paths["/servers/{id}"].get["x-vcontrolhub-action"]).toEqual({ group: "servers", action: "status", freshness: "stored" });
    expect(paths["/servers/monitor"].get["x-vcontrolhub-action"]).toEqual({ group: "servers", action: "probe", freshness: "monitor" });
    expect(paths["/commands/preview"].post[hint].body).toContain("command: string");
    expect(paths["/quick-services/{slug}"].patch[hint].params).toEqual(["slug"]);
    expect(paths["/quick-services/{slug}"].patch[hint].body).toContain('"start"');
    expect(paths["/quick-services/{slug}"].patch[hint].body).not.toMatch(/reveal|reset_credentials/);
    expect(paths["/commands/review"].post[hint]).toBeUndefined();
    expect(paths["/share-links"].delete[hint].confirmation).toMatchObject({ kind: "purge", acknowledgement: "allCustomers" });
    expect(paths["/share-links"].delete.parameters).toContainEqual(expect.objectContaining({ in: "header", name: "x-purge-revision" }));
    const mirror = paths["/sync-jobs/{id}/run"].post;
    expect(mirror[hint].confirmation).toMatchObject({ kind: "mirror", acknowledgement: "highLoss" });
    expect(mirror.parameters).toContainEqual(expect.objectContaining({ in: "path", name: "id" }));
    expect(mirror.parameters).toContainEqual(expect.objectContaining({ in: "header", name: "x-mirror-high-loss" }));
    expect(paths["/docker/containers"].get["x-vcontrolhub-token-approval-mode"]).toBeUndefined();
    expect(paths["/servers/{id}/sftp/upload"].post[scopes]).toEqual([["server:ssh"]]);
    for (const operation of listTokenOperations()) {
      const path = operation.path.slice(4).replace(/\[(\w+)\]/g, "{$1}");
      expect(path).not.toMatch(/^\/(mcp|webdav|admin|auth|api-tokens|account)(\/|$)/);
      const endpoint = paths[path][operation.method.toLowerCase()];
      expect(endpoint[scopes]).toEqual(operation.scopeGroups);
      expect(endpoint.security).toContainEqual({ apiTokenAuth: [] });
    }
  });

  it("follows configured cookie names", async () => {
    vi.stubEnv("AUTH_SESSION_COOKIE_NAME", "custom_session_cookie");
    try {
      const body = await (await GET(new Request("http://local/api/docs/openapi"))).json();
      expect(body.components.securitySchemes.cookieAuth.name).toBe("custom_session_cookie");
    } finally { vi.unstubAllEnvs(); }
  });

  it.each([["en", "backup list"], ["zh", "备份列表"]])("describes both backup response branches in %s", async (locale, list) => {
    const { paths } = await (await GET(new Request("http://local/api/docs/openapi", { headers: { cookie: `vps-locale=${locale}` } }))).json();
    const { description, responses } = paths["/backups"].get;
    expect(description).toContain(list);
    expect(description).toContain("?download=<id>");
    expect(description).toContain("backup:restore");
    expect(description.match(/backup:read/g)).toHaveLength(1);
    const binary = { schema: { type: "string", format: "binary" } };
    expect(responses["200"].content).toEqual({
      "application/json": { schema: expect.objectContaining({ required: ["backups", "summary"] }) },
      "application/gzip": binary, "application/octet-stream": binary,
    });
  });

  it("documents queued backups by default, synchronous completion and idle Agent updates", async () => {
    const { paths } = await (await GET(new Request("http://local/api/docs/openapi", { headers: { cookie: "vps-locale=en" } }))).json();
    const backup = paths["/backups"].post;
    expect(backup.parameters).toContainEqual(expect.objectContaining({ name: "wait", schema: expect.objectContaining({ default: "0" }) }));
    expect(backup.responses["202"].description).toContain("asynchronously by default");
    expect(backup.responses["202"].content["application/json"].schema.required).toEqual(["backup", "jobId", "taskId"]);
    expect(backup.responses["201"].description).toContain("?wait=1");
    const poll = paths["/agent/v1/poll"].post;
    expect(poll.requestBody.content["application/json"].schema.properties).toMatchObject({
      stopping: { type: "boolean" }, updateFailed: { type: "string", maxLength: 64 },
    });
    const response = poll.responses["200"].content["application/json"].schema;
    expect(response.required).not.toContain("update");
    expect(response.properties.update).toMatchObject({ required: ["version", "script"], properties: { script: { format: "byte" } } });
  });

  it("serves the authenticated OpenAPI spec at the route used by the API docs page", async () => {
    const response = await GET(new Request("http://local/api/docs/openapi"));
    expect(response.status).toBe(200);
    expect(requireApiSessionMock).toHaveBeenCalled();

    const body = await response.json();
    expect(body.openapi).toBe("3.0.3");
    expect(body.info.title).toContain("API");
    expect(body.paths).toHaveProperty("/login");
    expect(body.components.securitySchemes.apiTokenAuth).toMatchObject({
      type: "http",
      scheme: "bearer",
    });
    expect(body.paths["/images/upload"].post.responses).toHaveProperty("201");
    expect(body.paths["/images/upload"].post.security).toContainEqual({
      apiTokenAuth: [],
    });
    const expectedPaths = routeCatalog.apiRoutes.map((route) => route.path
      .replace(/^\/api/, "")
      .replace(/\[\[\.\.\.([^\]]+)\]\]/g, "{$1}")
      .replace(/\[\.\.\.([^\]]+)\]/g, "{$1}")
      .replace(/\[([^\]]+)\]/g, "{$1}") || "/");
    expect(Object.keys(body.paths).sort()).toEqual([...new Set(expectedPaths)].sort());
    expect(body.paths["/servers/{id}/rdp-probe"].get.security).toContainEqual({ apiTokenAuth: [] });
    expect(body.paths["/servers/{id}/rdp-probe"].get["x-vcontrolhub-permissions"]).toContain("server:read");
    // Machine protocol endpoints: agent bearer token, not session RBAC.
    expect(body.paths["/agent/v1/poll"].post.security).toEqual([{ agentTokenAuth: [] }]);
    expect(body.paths["/agent/v1/bootstrap"].get.security).toEqual([{ agentTokenAuth: [] }]);
    expect(body.paths["/agent/v1/poll"].post.requestBody.content["application/json"].schema.properties.result.required).toEqual(["jobId", "exitCode"]);
    expect(body.paths["/images/list"].get.parameters.find((p: { name: string }) => p.name === "limit").schema.maximum).toBe(100);
    expect(body.paths["/images/list"].get["x-vcontrolhub-contract"]).toBe("documented");
    expect(body.paths["/files/preferences"].patch["x-vcontrolhub-contract"]).toBe("catalog");
    const { getSessionCookieName } = await import("@/lib/auth/session");
    expect(body.components.securitySchemes.cookieAuth.name).toBe(getSessionCookieName());
    expect(body.paths["/agent/v1/poll"]).toHaveProperty("post");
    expect(body.paths["/agent/v1/bootstrap"]).toHaveProperty("get");
    expect(body.paths["/auth/rdp-ticket"]).toHaveProperty("post");
    expect(body.paths["/files/operations"]).toHaveProperty("post");
    expect(body.paths["/files/operations"]).toHaveProperty("patch");
    expect(body.paths["/files/preferences"]).toHaveProperty("get");
    expect(body.paths["/files/preferences"]).toHaveProperty("patch");
    expect(body.paths["/storage/webdav-download"]).toHaveProperty("get");
    expect(body.paths["/settings"]).toHaveProperty("patch");
    expect(body.paths["/settings"]).not.toHaveProperty("put");
    expect(body.paths["/storage/sftp"]).not.toHaveProperty("post");
    expect(body.paths["/backups/{id}/restore"].post.parameters).toContainEqual(
      expect.objectContaining({ name: "id", in: "path", required: true }),
    );
    expect(body.paths["/backups/{id}/restore"].post["x-vcontrolhub-permissions"]).toContain("backup:restore");
    expect(body.paths["/login"].post.security).toEqual([]);
    expect(body.paths["/auth/2fa/verify-login"].post.security).toEqual([]);
    expect(body.paths["/auth/2fa/recovery-codes"].post.security).toEqual([
      { cookieAuth: [] },
    ]);
    expect(body.paths["/status"].get.security).toEqual([]);
    expect(body.paths["/share/{token}"].get.security).toEqual([]);
    expect(body.paths["/webdav/{storageNodeId}/{path}"].get.security).toEqual([
      { basicAuth: [] }, { apiTokenAuth: [] },
    ]);
    const dav = body.paths["/webdav/{storageNodeId}/{path}"];
    expect(dav.options.security).toEqual([]);
    expect(dav.put["x-vcontrolhub-permissions"]).toEqual(["storage:write"]);
    expect(dav.delete["x-vcontrolhub-permissions"]).toEqual(["storage:delete"]);
    expect(dav.post["x-http-method-override"].MOVE.overwritePermissions).toEqual([["storage:delete"]]);
    expect(dav.post["x-http-method-override"].COPY.permissions).toEqual([["storage:read"], ["storage:write"]]);
    expect(body.paths["/itsm/inbound/{connectionId}"].post.security).toEqual([
      { webhookSignature: [] },
    ]);
    for (const path of ["/servers/monitor", "/storage/local", "/storage/sftp"]) {
      expect(body.paths[path].get.security).toContainEqual({ apiTokenAuth: [] });
    }
  });

  // The two entries a client could not follow: the monitor route reads `serverId` (and refuses a request
  // without it) where the spec said an optional `id`; sign-in takes a form post and always answers with a
  // redirect where the spec said a JSON body and 200/401.
  it("documents the monitor query and the sign-in form as the routes read them", async () => {
    const body = await (await GET(new Request("http://local/api/docs/openapi"))).json();

    expect(body.paths["/servers/monitor"].get.parameters).toEqual([
      expect.objectContaining({ name: "serverId", in: "query", required: true }),
    ]);

    const login = body.paths["/login"].post;
    expect(Object.keys(login.requestBody.content)).toEqual(["application/x-www-form-urlencoded"]);
    const form = login.requestBody.content["application/x-www-form-urlencoded"].schema;
    expect(form.required).toEqual(["username", "password"]);
    expect(Object.keys(form.properties)).toEqual(["username", "password", "next", "remember"]);
    expect(Object.keys(login.responses)).toEqual(["303", "413"]);
    expect(login.responses["303"].description).not.toBe("openapiSpec.paths./login.post.responses.303");
  });
});
