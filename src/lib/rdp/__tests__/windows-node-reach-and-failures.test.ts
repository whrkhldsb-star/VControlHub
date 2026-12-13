import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => {
  const model = () => ({
    findFirst: vi.fn(), findMany: vi.fn(), findUnique: vi.fn(), count: vi.fn(), update: vi.fn(), updateMany: vi.fn(),
    create: vi.fn(), createMany: vi.fn(), deleteMany: vi.fn(), upsert: vi.fn(),
  });
  return {
    $transaction: vi.fn(), $queryRaw: vi.fn(), $executeRaw: vi.fn(),
    job: model(), team: model(), server: model(), setting: model(), user: model(), storageNode: model(),
    imageUpload: model(), agentFileCall: model(), auditLog: model(), quickService: model(),
  };
});
const mocks = vi.hoisted(() => ({
  requirePermission: vi.fn(),
  createServerProfile: vi.fn(),
  createSshKey: vi.fn(),
  setServerDirectGatewayEnabled: vi.fn(),
  audit: vi.fn(async () => undefined),
  resolve: vi.fn(),
  impact: vi.fn(),
  bindings: vi.fn(),
  fileProxies: vi.fn(),
  pendingWrites: vi.fn(),
  sendEmail: vi.fn(),
  sendTelegram: vi.fn(),
  csrf: vi.fn(),
  refresh: vi.fn(),
  notify: vi.fn(async () => undefined),
  dockerStatus: vi.fn(),
}));

vi.mock("@/lib/db", () => ({ prisma: db }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh, push: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
vi.mock("@/lib/auth/authorization", () => ({ requirePermission: mocks.requirePermission, sessionHasPermission: () => true }));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: mocks.audit, auditSystemAction: mocks.audit }));
vi.mock("@/lib/concurrency/advisory-lock", () => ({
  acquireAdvisoryLock: vi.fn(async () => async () => undefined),
  lockForTransaction: vi.fn(async () => undefined),
  tryAcquireAdvisoryLock: vi.fn(async () => async () => undefined),
}));
vi.mock("@/lib/security/outbound-dns", () => ({ resolveOutboundAddresses: mocks.resolve, normalizedHostname: (h: string) => h }));
vi.mock("@/lib/server/terminal-handover", () => ({ drainTerminalSessions: vi.fn(), registerTerminalSession: vi.fn() }));
vi.mock("@/lib/notification/email", async (original) => ({
  ...(await original<typeof import("@/lib/notification/email")>()),
  sendEmail: mocks.sendEmail,
}));
vi.mock("@/lib/settings/telegram-transport", async (importOriginal) => ({ ...await importOriginal<typeof import("@/lib/settings/telegram-transport")>(), sendTelegramMessage: mocks.sendTelegram }));
import { t as serviceT } from "@/lib/i18n/service-translations";
import { browserT } from "@/lib/i18n/browser-translations";

const ADMIN = { userId: "u_admin", username: "admin", roles: ["admin"], currentTeamId: null, mustChangePassword: false, permissions: [] } as never;

beforeEach(() => {
  vi.clearAllMocks();
  db.$transaction.mockImplementation(async (fn: (tx: typeof db) => unknown) => fn(db));
  db.$queryRaw.mockResolvedValue([]);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("S2-P2-5 · where a Windows node may point depends on who registered it", () => {
  it("keeps a customer's node on a public IPv4 literal", async () => {
    const { assertRdpHostAllowed } = await import("@/lib/server/rdp-profile");
    expect(() => assertRdpHostAllowed("203.0.113.79", "CUSTOMER")).not.toThrow();
    for (const host of ["10.0.0.5", "192.168.1.20", "2001:db8::1", "win.example.com", "100.64.0.9"]) {
      expect(() => assertRdpHostAllowed(host, "CUSTOMER")).toThrow(serviceT("backend.rdp.publicHost"));
    }
  });

  it("lets a platform node be private, VPN, IPv6 or a name — never the hub itself or a metadata address", async () => {
    const { assertRdpHostAllowed, rdpProfileSchema } = await import("@/lib/server/rdp-profile");
    for (const host of ["10.0.0.5", "192.168.1.20", "100.64.0.9", "fd12:3456::10", "2606:4700::1111", "[2606:4700::1111]", "win-01.corp.example", "203.0.113.79"]) {
      expect(() => assertRdpHostAllowed(host, "PLATFORM")).not.toThrow();
    }
    for (const host of ["127.0.0.1", "::1", "169.254.169.254", "fe80::1", "fd00:ec2::254", "0.0.0.0", "localhost", "a.localhost", "bad host", "-x", "http://x"]) {
      expect(() => assertRdpHostAllowed(host, "PLATFORM")).toThrow();
    }
    // The profile schema checks the address syntax only (and drops IPv6 brackets).
    expect(rdpProfileSchema.parse({ name: "Win", host: "[fd12::5]", username: "Admin", password: "x" }).host).toBe("fd12::5");
    expect(rdpProfileSchema.safeParse({ name: "Win", host: "win.corp.example", username: "Admin", password: "x" }).success).toBe(true);
    expect(rdpProfileSchema.safeParse({ name: "Win", host: "a b", username: "Admin", password: "x" }).success).toBe(false);
  });

  it("checks what a platform node's host name resolves to before each connection", async () => {
    const { resolveRdpConnectAddress } = await import("@/lib/rdp/protocol");
    mocks.resolve.mockResolvedValueOnce([{ address: "10.1.2.3" }]);
    await expect(resolveRdpConnectAddress("win.corp.example", "PLATFORM")).resolves.toBeDefined();
    mocks.resolve.mockResolvedValueOnce([{ address: "10.1.2.3" }, { address: "127.0.0.1" }]);
    await expect(resolveRdpConnectAddress("win.corp.example", "PLATFORM")).rejects.toThrow(serviceT("backend.rdp.hostNotAllowed"));
    mocks.resolve.mockRejectedValueOnce(new Error("ENOTFOUND"));
    await expect(resolveRdpConnectAddress("nowhere.example", "PLATFORM")).rejects.toThrow(serviceT("backend.rdp.hostUnresolvable", { host: "nowhere.example" }));
    // A literal is not looked up.
    mocks.resolve.mockClear();
    await resolveRdpConnectAddress("10.0.0.5", "PLATFORM");
    expect(mocks.resolve).not.toHaveBeenCalled();
  });

  it("looks the name up for each new connection, not on every check of a running desktop", async () => {
    const { getRdpServer } = await import("@/lib/rdp/tickets");
    const node = {
      id: "w1", host: "win.corp.example", port: 3389, origin: "PLATFORM", operatingSystem: "WINDOWS", enabled: true,
      rdpPassword: "sealed", rdpIgnoreCertificate: false, rdpCertificateSha256: null,
    };
    db.server.findFirst.mockResolvedValue(node);
    mocks.resolve.mockRejectedValueOnce(new Error("EAI_AGAIN"));
    await expect(getRdpServer("w1", ADMIN)).rejects.toThrow(serviceT("backend.rdp.hostUnresolvable", { host: "win.corp.example" }));
    // The 5-second revalidation of a live desktop keeps the address rule but a passing DNS failure does not end it.
    await expect(getRdpServer("w1", ADMIN, { resolveHost: false })).resolves.toBe(node);
    expect(mocks.resolve).toHaveBeenCalledTimes(1);
    db.server.findFirst.mockResolvedValue({ ...node, host: "127.0.0.1" });
    await expect(getRdpServer("w1", ADMIN, { resolveHost: false })).rejects.toThrow(serviceT("backend.rdp.hostNotAllowed"));
    db.server.findFirst.mockReset();
  });
});

describe("S2-P2-6 · each remote-desktop failure is said for what it is", () => {
  it("passes guacd's upstream statuses on and tells a certificate failure apart", async () => {
    const { upstreamFailureStatus, preSessionFailureStatus } = await import("@/lib/rdp/ws");
    const { ForbiddenError, NotFoundError } = await import("@/lib/errors");
    expect(upstreamFailureStatus("519", "Unable to connect to RDP server.")).toBe("519");
    expect(upstreamFailureStatus("514", "Server timeout")).toBe("514");
    expect(upstreamFailureStatus("515", "TLS handshake failed: certificate verification failed")).toBe(String(0x0a07));
    expect(upstreamFailureStatus("517", "Conflict")).toBe("512");
    expect(preSessionFailureStatus("auth", new Error("Denied"), false)).toBe(String(0x0a03));
    expect(preSessionFailureStatus("ticket", new ForbiddenError(), false)).toBe(String(0x0a04));
    expect(preSessionFailureStatus("ticket", new NotFoundError(), false)).toBe(String(0x0a03));
    expect(preSessionFailureStatus("gateway", new Error("down"), false)).toBe(String(0x0a05));
    expect(preSessionFailureStatus("setup", new Error("Gateway full"), true)).toBe(String(0x0a06));
  });

  it("has a sentence with a hint for each, in both languages", () => {
    for (const key of ["rdp.error.unreachable", "rdp.error.refused", "rdp.error.timeout", "rdp.error.upstream", "rdp.error.certificate",
      "rdp.error.notPermitted", "rdp.error.ticketExpired", "rdp.error.gatewayDown", "rdp.error.gatewayFull"]) {
      expect(browserT(key, "en")).not.toBe(key);
      expect(browserT(key, "zh")).not.toBe(key);
    }
  });
});
