import { beforeEach, describe, expect, it, vi } from "vitest";

const { prismaMock, fetchSourceAppsMock } = vi.hoisted(() => ({
  prismaMock: {
    appSource: {
      findMany: vi.fn(),
      findUnique: vi.fn(),
      update: vi.fn(),
    },
    appSourceApp: {
      findMany: vi.fn(),
      // Own-row update: 0 means the slug is new, so it is created.
      updateMany: vi.fn(async () => ({ count: 0 })),
      create: vi.fn(),
      deleteMany: vi.fn(),
    },
  },
  fetchSourceAppsMock: vi.fn(),
}));

vi.mock("@/lib/db", () => ({
  prisma: prismaMock,
  isUniqueViolation: (error: unknown) => (error as { code?: string })?.code === "P2002",
}));
vi.mock("@/lib/logging", () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock("@/lib/concurrency/advisory-lock", () => ({ acquireAdvisoryLock: vi.fn(async () => async () => {}) }));
vi.mock("../adapters", () => ({ fetchSourceApps: fetchSourceAppsMock }));

const { getRemoteApps, syncAllSources, syncSource } = await import("../app-source-sync");

describe("app source catalog bounds", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    prismaMock.appSource.findMany.mockResolvedValue([]);
    prismaMock.appSourceApp.findMany.mockResolvedValue([]);
  });

  it("retains absent slugs when the adapter filtered a truncated raw response", async () => {
    prismaMock.appSource.findUnique.mockResolvedValueOnce({ id: "feed", name: "feed", enabled: true });
    fetchSourceAppsMock.mockResolvedValueOnce({ apps: [], complete: false });
    await expect(syncSource("feed")).resolves.toEqual({ synced: 0, errors: 0 });
    expect(prismaMock.appSourceApp.findMany).not.toHaveBeenCalled();
    expect(prismaMock.appSourceApp.deleteMany).not.toHaveBeenCalled();
  });

  it("limits remote Quick Services catalog reads so the API cannot hydrate an unbounded app list", async () => {
    prismaMock.appSourceApp.findMany.mockResolvedValueOnce([
      {
        slug: "jellyfin",
        name: "Jellyfin",
        category: "media",
        icon: "tv",
        description: "Media server",
        image: "jellyfin/jellyfin:latest",
        defaultPort: 8096,
        internalPort: null,
        path: "/",
        envJson: "{}",
        volumesJson: "[]",
        command: null,
        extraPortsJson: "[]",
        sourceVersion: null,
        source: { name: "LinuxServer" },
      },
    ]);

    await expect(getRemoteApps()).resolves.toEqual([
      expect.objectContaining({ slug: "jellyfin", sourceName: "LinuxServer" }),
    ]);
    expect(prismaMock.appSourceApp.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { source: { enabled: true }, slug: { notIn: expect.arrayContaining(["it-tools"]) } },
      // Read in pages of 500 by a stable cursor; the first page is this call.
      orderBy: [{ category: "asc" }, { name: "asc" }, { id: "asc" }],
      take: 500,
    }));
  });

  it("looks up an installation by exact slug outside the display cap", async () => {
    await getRemoteApps("feed-last");
    expect(prismaMock.appSourceApp.findMany).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      where: { source: { enabled: true }, slug: "feed-last" }, take: 1,
    }));
  });

  it("records failure without replacing an identically named built-in item", async () => {
    prismaMock.appSource.findUnique.mockResolvedValueOnce({ id: "feed", name: "feed", enabled: true });
    fetchSourceAppsMock.mockResolvedValueOnce({ apps: [{ slug: "it-tools" }], complete: true });
    expect(await syncSource("feed")).toEqual({ synced: 0, errors: 1 });
    expect(prismaMock.appSourceApp.create).not.toHaveBeenCalled();
    expect(prismaMock.appSource.update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ lastSyncStatus: "error", lastSyncError: expect.stringContaining("1 of 1") }),
    }));
  });

  it("reads an app's popularity back from what was stored of its source", async () => {
    const row = (slug: string, rawJson: string | null) => ({
      slug, name: slug, category: "media", icon: "tv", description: "", image: `${slug}:latest`, defaultPort: 8096, internalPort: null,
      path: "/", envJson: "{}", volumesJson: "[]", command: null, extraPortsJson: "[]", sourceVersion: null, rawJson, source: { name: "LinuxServer" },
    });
    prismaMock.appSourceApp.findMany.mockResolvedValueOnce([
      row("linuxserver-jellyfin", JSON.stringify({ name: "jellyfin", stars: 512, monthly_pulls: 3_400_000 })),
      row("feed-own", JSON.stringify({ stars: 7, monthlyPulls: 1200 })),
      row("old-sync", JSON.stringify({ name: "sonarr" })),
      row("cut-off", '{"name":"x","stars":3,"descr'),
      row("odd", JSON.stringify({ stars: "many", monthly_pulls: -5 })),
      row("none", null),
    ]);
    const apps = await getRemoteApps();
    expect(apps.map(({ slug, stars, monthlyPulls }) => ({ slug, stars, monthlyPulls }))).toEqual([
      { slug: "linuxserver-jellyfin", stars: 512, monthlyPulls: 3_400_000 },
      { slug: "feed-own", stars: 7, monthlyPulls: 1200 },
      { slug: "old-sync", stars: undefined, monthlyPulls: undefined },
      { slug: "cut-off", stars: undefined, monthlyPulls: undefined },
      { slug: "odd", stars: undefined, monthlyPulls: undefined },
      { slug: "none", stars: undefined, monthlyPulls: undefined },
    ]);
  });

  it("skips catalog rows with corrupt env/volumes/extraPorts JSON instead of throwing", async () => {
    prismaMock.appSourceApp.findMany.mockResolvedValueOnce([
      {
        slug: "bad",
        name: "Bad",
        category: "media",
        icon: "x",
        description: "",
        image: "bad",
        defaultPort: 1,
        internalPort: null,
        path: "/",
        envJson: "{not-json",
        volumesJson: "[]",
        command: null,
        extraPortsJson: "[]",
        sourceVersion: null,
        source: { name: "LinuxServer" },
      },
      {
        slug: "good",
        name: "Good",
        category: "media",
        icon: "x",
        description: "",
        image: "good",
        defaultPort: 2,
        internalPort: null,
        path: "/",
        envJson: "{}",
        volumesJson: "[]",
        command: null,
        extraPortsJson: "[]",
        sourceVersion: null,
        source: { name: "LinuxServer" },
      },
    ]);

    await expect(getRemoteApps()).resolves.toEqual([
      expect.objectContaining({ slug: "good" }),
    ]);
  });

  it("syncs the next page after the first fifty sources", async () => {
    const sources = Array.from({ length: 51 }, (_, i) => ({ id: `source-${String(i).padStart(2, "0")}`, name: `Source ${i}`, enabled: true }));
    prismaMock.appSource.findMany.mockResolvedValueOnce(sources.slice(0, 50)).mockResolvedValueOnce(sources.slice(50));
    prismaMock.appSource.findUnique.mockImplementation(({ where }) => sources.find(s => s.id === where.id));
    fetchSourceAppsMock.mockResolvedValue({ apps: [], complete: true });
    const result = await syncAllSources();
    expect(result).toHaveLength(51);
    expect(result.at(-1)).toMatchObject({ name: "Source 50", errors: 0 });
    expect(prismaMock.appSource.findMany.mock.calls[1]?.[0].where).toMatchObject({ enabled: true, id: { gt: "source-49" } });
  });

  it("limits enabled app-source sync enumeration and processes sources deterministically", async () => {
    prismaMock.appSource.findMany.mockResolvedValueOnce([]);

    await expect(syncAllSources()).resolves.toEqual([]);

    expect(prismaMock.appSource.findMany).toHaveBeenCalledWith({
      where: { enabled: true },
      orderBy: { id: "asc" },
      take: 50,
    });
    expect(fetchSourceAppsMock).not.toHaveBeenCalled();
  });

  it("syncSource upserts with bounded concurrency (cap 8)", async () => {
    // Generate 20 fake apps so we exercise chunked fan-out past the cap.
    const fakeApps = Array.from({ length: 20 }, (_, i) => ({
      slug: `app-${i}`,
      name: `App ${i}`,
      category: "test",
      icon: "x",
      description: "",
      image: `img-${i}`,
      defaultPort: 8000 + i,
      internalPort: null,
      path: "/",
      envJson: {},
      volumesJson: [],
      command: null,
      extraPorts: [],
      rawJson: null,
      sourceVersion: null,
    }));

    prismaMock.appSource.findUnique.mockResolvedValue({ id: "src1", name: "X", type: "lscr", url: "u", enabled: true });
    fetchSourceAppsMock.mockResolvedValueOnce({ apps: fakeApps, complete: true });
    prismaMock.appSourceApp.findMany.mockResolvedValueOnce([]);
    prismaMock.appSource.update.mockResolvedValue({});

    // Track the maximum number of row writes that were in-flight at once.
    let inFlight = 0;
    let maxInFlight = 0;
    prismaMock.appSourceApp.create.mockImplementation(async () => {
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await new Promise((r) => setTimeout(r, 5));
      inFlight--;
      return {};
    });

    const result = await syncSource("src1");

    expect(result.synced).toBe(20);
    expect(result.errors).toBe(0);
    expect(prismaMock.appSourceApp.create).toHaveBeenCalledTimes(20);
    // Cap is 8 — never more concurrent upserts than SYNC_UPSERT_CONCURRENCY.
    expect(maxInFlight).toBeLessThanOrEqual(8);
    expect(maxInFlight).toBeGreaterThan(0);
  });

  it("TR-040: syncSource isolates a single app failure without aborting the chunk", async () => {
    const apps = [
      { slug: "ok-1", name: "ok-1", category: "t", icon: "x", description: "", image: "i", defaultPort: 1, internalPort: null, path: "/", envJson: {}, volumesJson: [], command: null, extraPorts: [], rawJson: null, sourceVersion: null },
      { slug: "bad", name: "bad", category: "t", icon: "x", description: "", image: "i", defaultPort: 2, internalPort: null, path: "/", envJson: {}, volumesJson: [], command: null, extraPorts: [], rawJson: null, sourceVersion: null },
      { slug: "ok-2", name: "ok-2", category: "t", icon: "x", description: "", image: "i", defaultPort: 3, internalPort: null, path: "/", envJson: {}, volumesJson: [], command: null, extraPorts: [], rawJson: null, sourceVersion: null },
    ];
    prismaMock.appSource.findUnique.mockResolvedValue({ id: "src1", name: "X", type: "lscr", url: "u", enabled: true });
    fetchSourceAppsMock.mockResolvedValueOnce({ apps, complete: true });
    prismaMock.appSourceApp.findMany.mockResolvedValueOnce([]);
    prismaMock.appSource.update.mockResolvedValue({});

    prismaMock.appSourceApp.create.mockImplementation(async (args: { data: { slug: string } }) => {
      if (args.data.slug === "bad") throw new Error("boom");
      return {};
    });

    const result = await syncSource("src1");
    expect(result.synced).toBe(2);
    expect(result.errors).toBe(1);
  });
});