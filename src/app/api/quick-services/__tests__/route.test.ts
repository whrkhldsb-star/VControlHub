import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { mocks } = vi.hoisted(() => ({
  mocks: {
    requireApiPermission: vi.fn(),
    listQuickServices: vi.fn(),
    installService: vi.fn(),
    checkPort: vi.fn(),
    getUsedPorts: vi.fn(),
    allocatePort: vi.fn(),
    startService: vi.fn(),
    stopService: vi.fn(),
    uninstallService: vi.fn(),
    syncServiceStatus: vi.fn(),
    updateService: vi.fn(),
    enqueueQuickServiceJob: vi.fn(),
    getDockerEnvironmentStatus: vi.fn(),
    isRemotePortAvailable: vi.fn(),
    getRemoteUsedPorts: vi.fn(),
    getRemoteApps: vi.fn(),
    serverFindMany: vi.fn(async () => [] as Array<{ id: string; name: string; host: string }>),
    serverFindUnique: vi.fn(),
    userServerAccessFindUnique: vi.fn(async () => null),
  },
}));

vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: mocks.requireApiPermission }));
vi.mock("@/lib/quick-service/catalog", () => ({
  SERVICE_CATALOG: [{ slug: "alist", name: "AList", category: "storage", icon: "box", description: "files", image: "alist:latest", defaultPort: 5244, path: "/" }],
}));
vi.mock("@/lib/quick-service/service", () => ({
  listQuickServices: mocks.listQuickServices,
  installService: mocks.installService,
  checkPort: mocks.checkPort,
  getUsedPorts: mocks.getUsedPorts,
  allocatePort: mocks.allocatePort,
  releasePortReservation: vi.fn(),
  startService: mocks.startService,
  stopService: mocks.stopService,
  uninstallService: mocks.uninstallService,
  syncServiceStatus: mocks.syncServiceStatus,
  updateService: mocks.updateService,
}));
vi.mock("@/lib/quick-service/docker-cli", () => ({
  HUB_HOST_INSTANCE_KEY: "hub-host",
  getDockerEnvironmentStatusFor: vi.fn(async () => ({ available: true, running: true, version: "Docker", message: null, installHint: null, scope: "hub-host" })),
  getDockerEnvironmentStatus: mocks.getDockerEnvironmentStatus,
  isRemotePortAvailable: mocks.isRemotePortAvailable,
  getRemoteUsedPorts: mocks.getRemoteUsedPorts,
  dockerExecSync: vi.fn(),
  dockerErrorMessage: vi.fn(),
  getContainerHealth: vi.fn(),
  getContainerLogTail: vi.fn(),
}));
vi.mock("@/lib/quick-service/job-worker", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/quick-service/job-worker")>()),
  enqueueQuickServiceJob: mocks.enqueueQuickServiceJob,
}));
vi.mock("@/lib/db", () => ({
  prisma: {
    server: {
      findMany: mocks.serverFindMany,
      findUnique: mocks.serverFindUnique,
    },
    userServerAccess: { findUnique: mocks.userServerAccessFindUnique },
  },
}));
vi.mock("@/lib/quick-service/app-source-sync", async original => ({
  ...await original<typeof import("@/lib/quick-service/app-source-sync")>(),
  getRemoteApps: mocks.getRemoteApps,
}));

const rootRoute = await import("../route");
const { resetQuickServiceRouteCachesForTests } = await import("@/lib/quick-service/route-probe-cache");
const slugRoute = await import("../[slug]/route");
const checkPortRoute = await import("../check-port/route");

async function body(response: Response) {
  return response.json() as Promise<Record<string, unknown>>;
}

describe("/api/quick-services routes", () => {
  afterEach(() => vi.unstubAllEnvs());
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubEnv("AUTH_SESSION_SECRET", "test-only-community-template-review-key");
    mocks.requireApiPermission.mockResolvedValue({
      session: { userId: "u1", username: "alice", roles: ["admin"], mustChangePassword: false, currentTeamId: null },
    });
    // The route caches used ports (15 s) and docker status (45 s) per target (A6-10).
    resetQuickServiceRouteCachesForTests();
    mocks.listQuickServices.mockResolvedValue([]);
    mocks.installService.mockResolvedValue({ id: "svc1", slug: "alist", status: "installing", port: 5244 });
    mocks.checkPort.mockReturnValue({ available: true });
    mocks.getUsedPorts.mockReturnValue([{ port: 3000, usedBy: "vcontrolhub" }]);
    mocks.getDockerEnvironmentStatus.mockReturnValue({ available: true, running: true, version: "Docker 26", message: null, installHint: null });
    mocks.isRemotePortAvailable.mockResolvedValue(true);
    mocks.getRemoteUsedPorts.mockResolvedValue([22, 443]);
    mocks.allocatePort.mockReturnValue(5244);
    mocks.startService.mockResolvedValue(undefined);
    mocks.stopService.mockResolvedValue(undefined);
    mocks.uninstallService.mockResolvedValue(undefined);
    mocks.syncServiceStatus.mockResolvedValue("running");
    mocks.updateService.mockResolvedValue({ status: "running", health: "healthy", logTail: "ready" });
    mocks.enqueueQuickServiceJob.mockResolvedValue({ job: { id: "job_qs_1", status: "PENDING" }, taskId: "job:job_qs_1", reused: false });
    mocks.getRemoteApps.mockResolvedValue([]);
    mocks.serverFindMany.mockResolvedValue([]);
    mocks.serverFindUnique.mockImplementation(async ({ where }) => ({
      id: where.id, teamId: "team_a", host: "node.test", port: 22, username: "user", hostKeySha256: "pin",
      managementMode: "DIRECT", agentTokenHash: null, enabled: true,
    }));
  });

  it("uses docker:manage rather than broad user management for Quick Services access", async () => {
    const response = await rootRoute.GET(new Request("http://local/api/quick-services"));

    expect(response.status).toBe(200);
    expect(mocks.requireApiPermission).toHaveBeenCalledWith("docker:manage");
    expect(mocks.requireApiPermission).not.toHaveBeenCalledWith("user:manage");
  });

  it("short-circuits when the user lacks Quick Services manage permission", async () => {
    mocks.requireApiPermission.mockResolvedValueOnce(Response.json({ error: "Insufficient permissions" }, { status: 403 }));

    const response = await rootRoute.GET(new Request("http://local/api/quick-services"));

    expect(response.status).toBe(403);
    expect(await body(response)).toEqual({ error: "Insufficient permissions" });
    expect(mocks.listQuickServices).not.toHaveBeenCalled();
  });

  it("lists local and remote catalog entries with installed status", async () => {
    mocks.listQuickServices.mockResolvedValueOnce([{ id: "svc1", slug: "alist", status: "running", containerId: "c1", port: 5244, error: null }]);
    mocks.getRemoteApps.mockResolvedValueOnce([{ slug: "jellyfin", name: "Jellyfin", category: "media", icon: "tv", description: "media", image: "jellyfin", defaultPort: 8096, path: "/", sourceName: "LinuxServer", stars: 10, monthlyPulls: 20 }]);

    const response = await rootRoute.GET(new Request("http://local/api/quick-services"));
    const json = await body(response);

    expect(response.status).toBe(200);
    expect(json.catalog).toEqual([expect.objectContaining({ slug: "alist", status: "running", id: "svc1", source: "local" })]);
    expect(json.remoteCatalog).toEqual([expect.objectContaining({ slug: "jellyfin", source: "LinuxServer", monthlyPulls: 20 })]);
    expect(json.usedPorts).toEqual([{ port: 3000, usedBy: "vcontrolhub" }]);
  });

  it("requires the reviewed community definition before enqueue and keeps private defaults out of the catalog", async () => {
    const url = "http://local/api/quick-services";
    const app = { slug: "fixture-demo", name: "Demo", image: "fixture/demo:1", defaultPort: 8090, envJson: { SETTING: "private-default" } };
    mocks.getRemoteApps.mockResolvedValue([app]);
    const catalog = async () => (await rootRoute.GET(new Request(url))).json();
    const post = (revision?: string, locale = "en") => rootRoute.POST(new Request(url, { method: "POST", headers: { cookie: `vps-locale=${locale}` }, body: JSON.stringify({ slug: app.slug, revision, customPort: 8081 }) }));
    const first = await catalog();
    const reviewed = first.remoteCatalog[0].revision;
    expect(reviewed).toMatch(/^[a-f0-9]{64}$/);
    expect(JSON.stringify(first)).not.toContain(app.envJson.SETTING);
    expect(first.catalog[0]).not.toHaveProperty("revision");
    mocks.getRemoteApps.mockResolvedValue([{ ...app, envJson: { SETTING: "updated-private-default" } }]);
    expect((await catalog()).remoteCatalog[0].revision).not.toBe(reviewed);
    mocks.getRemoteApps.mockResolvedValue([{ ...app, image: "fixture/demo:2" }]);
    for (const [revision, locale, expected] of [[reviewed, "en", "The app configuration changed."], [undefined, "zh", "应用配置已更新"]] as const) {
      const denied = await post(revision, locale);
      expect(denied.status).toBe(409);
      const state = await denied.json();
      expect(state).toMatchObject({ reviewChanged: true, error: expect.stringContaining(expected) });
      expect(state.portConflict).not.toBe(true);
    }
    expect(mocks.enqueueQuickServiceJob).not.toHaveBeenCalled();
    const current = (await catalog()).remoteCatalog[0].revision;
    expect((await post(current)).status).toBe(202);
    expect(mocks.enqueueQuickServiceJob).toHaveBeenCalledOnce();
    expect(mocks.enqueueQuickServiceJob).toHaveBeenCalledWith(expect.objectContaining({ payload: expect.objectContaining({
      revision: current, customPort: 8081, template: expect.objectContaining({ image: "fixture/demo:2" }),
    }) }));
  });

  describe("hub-host scope requires a platform manager", () => {
    /**
     * Omitting `serverId` targets the hub host — the platform's own Docker
     * daemon. `docker:manage` alone must not reach it: the permission is part of
     * the default `operator` role, and installing on the hub host runs
     * `docker run` against the control plane's daemon. Two catalogue templates
     * (Portainer, Gladys) declare `allowDockerSocket: true`, so a tenant
     * operator could bind-mount that socket into a container they control — a
     * container escape onto the host that holds every tenant's SSH keys.
     * Uninstall with `deleteVolumes` additionally rm -rf's host paths.
     *
     * Same rule and same helper as `/api/docker/*`; these cases exist because
     * the quick-service routes were missed when that guard was introduced.
     */
    const operatorSession = {
      session: {
        userId: "u2",
        username: "ops",
        roles: ["operator"],
        permissions: ["docker:manage"],
        mustChangePassword: false,
        currentTeamId: "team_a",
      },
    };

    beforeEach(() => {
      mocks.requireApiPermission.mockResolvedValue(operatorSession);
    });

    it("lists no hub-host service, only the caller's own install targets", async () => {
      const response = await rootRoute.GET(new Request("http://local/api/quick-services"));
      expect(response.status).toBe(200);
      const body = await response.json();
      expect(body.hubHostDenied).toBe(true);
      expect(body.catalog).toEqual([]);
      expect(body.installed).toEqual([]);
      expect(body.instanceKey).toBeNull();
      expect(Array.isArray(body.servers)).toBe(true);
      expect(mocks.listQuickServices).not.toHaveBeenCalled();
    });

    it("refuses to install on the hub host without enqueueing a job", async () => {
      const response = await rootRoute.POST(
        new Request("http://local/api/quick-services", {
          method: "POST",
          body: JSON.stringify({ slug: "alist" }),
        }),
      );
      expect(response.status).toBe(403);
      expect(mocks.enqueueQuickServiceJob).not.toHaveBeenCalled();
    });

    it.each(["start", "stop", "sync", "update"])(
      "refuses the hub-host %s lifecycle action",
      async (action) => {
        const response = await slugRoute.PATCH(
          new Request("http://local/api/quick-services/alist", {
            method: "PATCH",
            body: JSON.stringify({ action }),
          }),
          { params: Promise.resolve({ slug: "alist" }) },
        );
        expect(response.status).toBe(403);
        expect(mocks.enqueueQuickServiceJob).not.toHaveBeenCalled();
      },
    );

    it("refuses to uninstall a hub-host service", async () => {
      const response = await slugRoute.DELETE(
        new Request("http://local/api/quick-services/alist", { method: "DELETE" }),
        { params: Promise.resolve({ slug: "alist" }) },
      );
      expect(response.status).toBe(403);
      expect(mocks.enqueueQuickServiceJob).not.toHaveBeenCalled();
    });

    it("refuses a hub-host uninstall that also asks to delete host volumes", async () => {
      // The worst variant: rm -rf of host paths under /opt or /srv on the
      // control plane.
      const response = await slugRoute.DELETE(
        new Request("http://local/api/quick-services/alist", {
          method: "DELETE",
          body: JSON.stringify({ deleteVolumes: true }),
        }),
        { params: Promise.resolve({ slug: "alist" }) },
      );
      expect(response.status).toBe(403);
      expect(mocks.enqueueQuickServiceJob).not.toHaveBeenCalled();
    });

    it("refuses to enumerate hub-host ports", async () => {
      // The used-port list is a port scan of the control plane.
      const response = await checkPortRoute.GET(
        new Request("http://local/api/quick-services/check-port?action=used-ports"),
      );
      expect(response.status).toBe(403);
      expect(mocks.getUsedPorts).not.toHaveBeenCalled();
    });

    it("still allows the operator's own server for each verb", async () => {
      mocks.serverFindUnique.mockResolvedValue({ id: "srv_a", teamId: "team_a", enabled: true, name: "vps-a" } as never);
      mocks.enqueueQuickServiceJob.mockResolvedValue({ job: { id: "job1", status: "PENDING" }, taskId: "task1", reused: false });

      const patch = await slugRoute.PATCH(
        new Request("http://local/api/quick-services/alist", {
          method: "PATCH",
          body: JSON.stringify({ action: "stop", serverId: "srv_a" }),
        }),
        { params: Promise.resolve({ slug: "alist" }) },
      );
      expect(patch.status).toBe(202);

      const del = await slugRoute.DELETE(
        new Request("http://local/api/quick-services/alist", {
          method: "DELETE",
          body: JSON.stringify({ serverId: "srv_a" }),
        }),
        { params: Promise.resolve({ slug: "alist" }) },
      );
      expect(del.status).toBe(202);
    });

    it("lets a platform manager keep using the hub host", async () => {
      mocks.requireApiPermission.mockResolvedValue({
        session: {
          userId: "u1",
          username: "alice",
          roles: ["admin"],
          permissions: ["docker:manage", "team:manage"],
          mustChangePassword: false,
          currentTeamId: null,
        },
      });
      const response = await rootRoute.GET(new Request("http://local/api/quick-services"));
      expect(response.status).toBe(200);
      expect(mocks.listQuickServices).toHaveBeenCalledWith("hub-host", null);
    });
  });

  it("excludes unassigned legacy servers from the non-admin install-target picker", async () => {
    mocks.requireApiPermission.mockResolvedValueOnce({
      session: {
        userId: "u2",
        username: "ops",
        roles: ["operator"],
        mustChangePassword: false,
        currentTeamId: "team_a",
      },
    });
    mocks.serverFindMany.mockResolvedValueOnce([
      { id: "srv_a", name: "team-a-vps", host: "10.0.0.1" },
    ]);

    // A tenant operator must name one of their own servers: the hub-host scope
    // (no serverId) is platform infrastructure and now answers 403.
    mocks.serverFindUnique.mockResolvedValueOnce({ id: "srv_a", teamId: "team_a" } as never);
    const response = await rootRoute.GET(
      new Request("http://local/api/quick-services?serverId=srv_a"),
    );
    const json = await body(response);

    expect(response.status).toBe(200);
    expect(mocks.serverFindMany).toHaveBeenCalledWith({
      where: {
        enabled: true, operatingSystem: "LINUX",
        AND: [
          { teamId: "team_a" },
          { team: { deletedAt: null }, OR: [
            { userAccess: { none: { userId: "u2" } } },
            { userAccess: { some: { userId: "u2", canManage: true } } },
          ] },
        ],
      },
      orderBy: [{ name: "asc" }, { id: "asc" }],
      take: 200,
      select: { id: true, name: true, host: true },
    });
    expect(json.servers).toEqual([{ id: "srv_a", name: "team-a-vps", host: "10.0.0.1" }]);
  });

  it("shows listening ports from the selected remote VPS", async () => {
    const response = await rootRoute.GET(new Request("http://local/api/quick-services?serverId=srv_remote"));
    const json = await body(response);

    expect(response.status).toBe(200);
    expect(json.usedPorts).toEqual([22, 443]);
    expect(mocks.getRemoteUsedPorts).toHaveBeenCalledWith(expect.objectContaining({ kind: "remote", serverId: "srv_remote", expectedTeamId: "team_a", endpoint: expect.objectContaining({ host: "node.test", hostKeySha256: "pin" }) }));
    expect(mocks.getUsedPorts).not.toHaveBeenCalled();
  });

  it("does not send the installed services' environment (generated admin passwords) to the page", async () => {
    // As the row stores it: JSON text. Counted as an object it gave the length of the text.
    mocks.listQuickServices.mockResolvedValueOnce([
      { id: "svc1", slug: "alist", status: "running", containerId: "c1", port: 5244, error: null, envJson: JSON.stringify({ ADMIN_PASSWORD: "s3cret-generated", TZ: "UTC" }) },
      { id: "svc2", slug: "it-tools", status: "running", containerId: "c2", port: 8112, error: null, envJson: "{}" },
      { id: "svc3", slug: "memos", status: "running", containerId: "c3", port: 5230, error: null, envJson: "not json" },
    ]);

    const response = await rootRoute.GET(new Request("http://local/api/quick-services"));
    const json = await body(response);

    expect(response.status).toBe(200);
    expect(JSON.stringify(json)).not.toContain("s3cret-generated");
    const installed = (json as { installed: Array<Record<string, unknown>> }).installed;
    expect(installed[0]).toMatchObject({ slug: "alist", envKeyCount: 2 });
    expect(installed[0]).not.toHaveProperty("envJson");
    expect(installed[1]).toMatchObject({ slug: "it-tools", envKeyCount: 0 });
    expect(installed[2]).toMatchObject({ slug: "memos", envKeyCount: 0 });
  });

  it("still lists the services when the selected VPS cannot be probed for its listening ports", async () => {
    // getRemoteUsedPorts throws for an unreachable host, a changed host key or a Windows server: the whole page was a 500.
    mocks.getRemoteUsedPorts.mockRejectedValueOnce(new Error("SSH unreachable"));

    const response = await rootRoute.GET(new Request("http://local/api/quick-services?serverId=srv_remote"));
    const json = await body(response);

    expect(response.status).toBe(200);
    expect(json.usedPorts).toEqual([]);
  });

  it("queues a cross-customer administrator install under the actual owner with a pinned endpoint", async () => {
    const response = await rootRoute.POST(new Request("http://local/api/quick-services", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ slug: "alist", serverId: "srv_remote" }),
    }));
    expect(response.status).toBe(202);
    expect(mocks.enqueueQuickServiceJob).toHaveBeenCalledWith(expect.objectContaining({
      teamId: "team_a", payload: expect.objectContaining({ endpointFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/) }),
    }));
  });

  it("queues local service installation for the authorized user", async () => {
    const response = await rootRoute.POST(new Request("http://local/api/quick-services", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: "alist", customPort: 5244 }),
    }));

    expect(response.status).toBe(202);
    expect(mocks.enqueueQuickServiceJob).toHaveBeenCalledWith({
      title: "Install quick service: AList",
      teamId: null,
      createdBy: "u1",
      payload: expect.objectContaining({
        action: "install",
        slug: "alist",
        instanceKey: "hub-host",
        serverId: null,
        template: expect.objectContaining({ slug: "alist", initialPassword: expect.any(String) }),
        customPort: 5244,
        installNoticeCredentials: [
          { label: "Account", value: "admin" },
          { label: "Initial password", value: expect.any(String) },
        ],
        installNoticeNotes: ["AList initial admin password has been auto-set after container startup."],
      }),
    });
    expect(mocks.installService).not.toHaveBeenCalled();
    const json = await body(response) as { credentialsPending: boolean; queued: boolean; jobId: string; taskId: string };
    expect(json).toMatchObject({ queued: true, jobId: "job_qs_1", taskId: "job:job_qs_1", credentialsPending: true });
    // S2-P1-2: the generated password is not in the answer (no client showed it; it only reached logs and
    // tooling). It is delivered through the reveal link once the container runs.
    expect(json).not.toHaveProperty("notice");
    const queuedPassword = (mocks.enqueueQuickServiceJob.mock.calls[0]![0] as { payload: { installNoticeCredentials: Array<{ value: string }> } }).payload.installNoticeCredentials[1]!.value;
    expect(JSON.stringify(json)).not.toContain(queuedPassword);
  });

  it("returns the reused task's own sign-in details, not ones it will not use", async () => {
    // A repeated request reused the queued task, which installs with its own
    // generated settings, yet answered with the new request's details.
    const queuedCredentials = [{ label: "Account", value: "admin" }, { label: "Initial password", value: "the-queued-one" }];
    const reusedJob = (createdBy: string) => ({
      job: { id: "job_qs_1", status: "PENDING", createdBy, payload: { action: "install", slug: "alist", template: { slug: "alist" }, installNoticeCredentials: queuedCredentials, installNoticeNotes: ["note"] } },
      taskId: "job:job_qs_1",
      reused: true,
    });
    const post = () => rootRoute.POST(new Request("http://local/api/quick-services", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ slug: "alist", customPort: 5244 }) }));

    mocks.enqueueQuickServiceJob.mockResolvedValueOnce(reusedJob("u1"));
    const own = await body(await post());
    // The queued task's own details reach whoever queued it through the reveal link, never this answer.
    expect(own).toMatchObject({ reused: true, credentialsPending: true });
    expect(JSON.stringify(own)).not.toContain("the-queued-one");

    // Someone else's queued task: they are the one who gets the details.
    mocks.enqueueQuickServiceJob.mockResolvedValueOnce(reusedJob("u_other"));
    const other = await body(await post());
    expect(other).toMatchObject({ reused: true, credentialsPending: false });
    expect(JSON.stringify(other)).not.toContain("the-queued-one");
  });

  it("returns 409 when a requested custom port is already used", async () => {
    mocks.checkPort.mockReturnValueOnce({ available: false, usedBy: "AList" });

    const response = await rootRoute.POST(new Request("http://local/api/quick-services", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: "alist", customPort: 5244 }),
    }));

    expect(response.status).toBe(409);
    expect(await body(response)).toEqual({ error: "port 5244 is already in use (AList), please change port and retry", portConflict: true, usedBy: "AList" });
    expect(mocks.installService).not.toHaveBeenCalled();
  });

  it("maps enqueue-time port conflicts to 409", async () => {
    mocks.enqueueQuickServiceJob.mockRejectedValueOnce(new Error("port 5244 is already in use"));

    const response = await rootRoute.POST(new Request("http://local/api/quick-services", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ slug: "alist" }),
    }));

    expect(response.status).toBe(409);
    expect(await body(response)).toEqual({ error: "port 5244 is already in use", portConflict: true });
  });

  it("queues slug actions through the guarded route", async () => {
    const response = await slugRoute.PATCH(new Request("http://local/api/quick-services/alist", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "sync" }),
    }), { params: Promise.resolve({ slug: "alist" }) });

    expect(response.status).toBe(202);
    expect(await body(response)).toMatchObject({ success: true, queued: true, jobId: "job_qs_1", taskId: "job:job_qs_1", status: "PENDING" });
    expect(mocks.enqueueQuickServiceJob).toHaveBeenCalledWith(expect.objectContaining({ createdBy: "u1", payload: { action: "sync", slug: "alist", instanceKey: "hub-host", serverId: null } }));
    expect(mocks.syncServiceStatus).not.toHaveBeenCalled();
  });

  it("queues service update through the guarded slug route", async () => {
    const response = await slugRoute.PATCH(new Request("http://local/api/quick-services/alist", {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "update" }),
    }), { params: Promise.resolve({ slug: "alist" }) });

    expect(response.status).toBe(202);
    expect(await body(response)).toMatchObject({ success: true, queued: true, jobId: "job_qs_1", taskId: "job:job_qs_1" });
    expect(mocks.enqueueQuickServiceJob).toHaveBeenCalledWith(expect.objectContaining({ payload: { action: "update", slug: "alist", instanceKey: "hub-host", serverId: null } }));
    expect(mocks.updateService).not.toHaveBeenCalled();
  });

  it("queues service uninstall through the guarded route", async () => {
    const response = await slugRoute.DELETE(new Request("http://local/api/quick-services/alist", { method: "DELETE" }), { params: Promise.resolve({ slug: "alist" }) });

    expect(response.status).toBe(202);
    expect(await body(response)).toMatchObject({ success: true, queued: true, deleteVolumes: false, jobId: "job_qs_1", taskId: "job:job_qs_1" });
    expect(mocks.enqueueQuickServiceJob).toHaveBeenCalledWith(expect.objectContaining({ payload: { action: "uninstall", slug: "alist", deleteVolumes: false, instanceKey: "hub-host", serverId: null } }));
    expect(mocks.uninstallService).not.toHaveBeenCalled();
  });

  it("passes deleteVolumes option when uninstalling with data removal", async () => {
    const response = await slugRoute.DELETE(new Request("http://local/api/quick-services/alist", {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deleteVolumes: true }),
    }), { params: Promise.resolve({ slug: "alist" }) });

    expect(response.status).toBe(202);
    expect(await body(response)).toMatchObject({ success: true, queued: true, deleteVolumes: true });
    expect(mocks.enqueueQuickServiceJob).toHaveBeenCalledWith(expect.objectContaining({ payload: { action: "uninstall", slug: "alist", deleteVolumes: true, instanceKey: "hub-host", serverId: null } }));
  });

  it("rejects remote data deletion instead of claiming retained directories were removed", async () => {
    const response = await slugRoute.DELETE(new Request("http://local/api/quick-services/alist", {
      method: "DELETE",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ deleteVolumes: true, serverId: "srv_remote" }),
    }), { params: Promise.resolve({ slug: "alist" }) });

    expect(response.status).toBe(400);
    expect(mocks.enqueueQuickServiceJob).not.toHaveBeenCalled();
  });

  it("checks and allocates ports", async () => {
    const checkResponse = await checkPortRoute.GET(new Request("http://local/api/quick-services/check-port?port=5244"));
    const allocateResponse = await checkPortRoute.GET(new Request("http://local/api/quick-services/check-port?action=allocate&preferred=5244"));

    expect(checkResponse.status).toBe(200);
    expect(await body(checkResponse)).toEqual({ port: 5244, available: true });
    expect(allocateResponse.status).toBe(200);
    expect(await body(allocateResponse)).toEqual({ port: 5244, available: true });
    expect(mocks.allocatePort).toHaveBeenCalledWith(5244, expect.any(Symbol));
  });

  it("checks the selected remote VPS instead of the hub host", async () => {
    const response = await checkPortRoute.GET(
      new Request("http://local/api/quick-services/check-port?port=5244&serverId=srv_remote"),
    );

    expect(response.status).toBe(200);
    expect(await body(response)).toEqual({ port: 5244, available: true, usedBy: null });
    expect(mocks.isRemotePortAvailable).toHaveBeenCalledWith(expect.objectContaining({ kind: "remote", serverId: "srv_remote", expectedTeamId: "team_a", endpoint: expect.objectContaining({ host: "node.test", hostKeySha256: "pin" }) }), 5244);
    expect(mocks.checkPort).not.toHaveBeenCalled();
  });

  it("allocates a remote port from one listening-port inventory", async () => {
    mocks.getRemoteUsedPorts.mockResolvedValueOnce([5244, 5245]);
    const response = await checkPortRoute.GET(
      new Request("http://local/api/quick-services/check-port?action=allocate&preferred=5244&serverId=srv_remote"),
    );

    expect(response.status).toBe(200);
    expect(await body(response)).toEqual({ port: 5246, available: true });
    expect(mocks.getRemoteUsedPorts).toHaveBeenCalledTimes(1);
    expect(mocks.isRemotePortAvailable).not.toHaveBeenCalled();
  });
});
