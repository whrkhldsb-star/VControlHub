import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  server: { findFirst: vi.fn() },
  rdpTicket: { findUnique: vi.fn(), deleteMany: vi.fn(), create: vi.fn() },
}));
const mocks = vi.hoisted(() => ({ resolve: vi.fn(), csrf: vi.fn(), refresh: vi.fn() }));

vi.mock("@/lib/db", () => ({ prisma: db }));
vi.mock("@/lib/security/outbound-dns", () => ({ resolveOutboundAddresses: mocks.resolve, normalizedHostname: (host: string) => host }));
import { t as serviceT } from "@/lib/i18n/service-translations";
import { assertRdpNameCertificatePolicy, rdpAddressLiteral, resolveRdpConnectAddress } from "@/lib/rdp/protocol";
import { consumeRdpTicket, getRdpServer, hashRdpValue, rdpEndpointHash } from "@/lib/rdp/tickets";

const ADMIN = { userId: "u_admin", username: "admin", roles: ["admin"], currentTeamId: null, mustChangePassword: false, permissions: [] } as never;

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/* ── FR1-P2-1 RDP address pinning ───────────────────────────────── */

describe("FR1-P2-1 · a named node is resolved once and connected by that address", () => {
  const named = {
    id: "w1", host: "win.corp.example", port: 3389, username: "Administrator", origin: "PLATFORM", operatingSystem: "WINDOWS", enabled: true,
    rdpPassword: "sealed", rdpDomain: null, rdpIgnoreCertificate: true, rdpCertificateSha256: null, teamId: "team",
  };
  const previousPinGateway = process.env.RDP_EXCLUSIVE_PIN_GATEWAY;
  const previousOrigins = process.env.SSH_WS_ALLOWED_ORIGINS;
  afterEach(() => {
    db.server.findFirst.mockReset();
    mocks.resolve.mockReset();
    if (previousPinGateway === undefined) delete process.env.RDP_EXCLUSIVE_PIN_GATEWAY; else process.env.RDP_EXCLUSIVE_PIN_GATEWAY = previousPinGateway;
    if (previousOrigins === undefined) delete process.env.SSH_WS_ALLOWED_ORIGINS; else process.env.SSH_WS_ALLOWED_ORIGINS = previousOrigins;
  });

  it("returns the one checked address: every answer vetted, IPv4 preferred, a literal as it is", async () => {
    mocks.resolve.mockResolvedValueOnce([{ address: "10.1.2.3" }]);
    await expect(resolveRdpConnectAddress("win.corp.example", "PLATFORM")).resolves.toBe("10.1.2.3");
    mocks.resolve.mockResolvedValueOnce([{ address: "fd12::5" }, { address: "10.9.9.9" }]);
    await expect(resolveRdpConnectAddress("win.corp.example", "PLATFORM")).resolves.toBe("10.9.9.9");
    mocks.resolve.mockResolvedValueOnce([{ address: "fd12::5" }, { address: "fd12::6" }]);
    await expect(resolveRdpConnectAddress("win.corp.example", "PLATFORM")).resolves.toBe("fd12::5");
    // One reserved answer among good ones refuses the name: the gateway is not sent to "the good one".
    mocks.resolve.mockResolvedValueOnce([{ address: "10.1.2.3" }, { address: "169.254.169.254" }]);
    await expect(resolveRdpConnectAddress("win.corp.example", "PLATFORM")).rejects.toThrow(serviceT("backend.rdp.hostNotAllowed"));
    mocks.resolve.mockResolvedValueOnce([{ address: "127.0.0.1" }]);
    await expect(resolveRdpConnectAddress("rebind.example", "PLATFORM")).rejects.toThrow(serviceT("backend.rdp.hostNotAllowed"));
    mocks.resolve.mockClear();
    await expect(resolveRdpConnectAddress("[fd12::5]", "PLATFORM")).resolves.toBe("fd12::5");
    await expect(resolveRdpConnectAddress("203.0.113.10", "CUSTOMER")).resolves.toBe("203.0.113.10");
    expect(mocks.resolve).not.toHaveBeenCalled();
  });

  it("tells an address the gateway dials as written from anything it could look up", () => {
    expect(rdpAddressLiteral("192.0.2.10")).toBe("192.0.2.10");
    expect(rdpAddressLiteral("[fd12::5]")).toBe("fd12::5");
    expect(rdpAddressLiteral("::ffff:192.0.2.10")).toBe("::ffff:192.0.2.10");
    for (const host of ["win.corp.example", "localhost", "127.1", "0x7f.0.0.1", "010.1.1.1", "1.2.3.256", "1.2.3.4.", "fe80::1%eth0", ""]) {
      expect(rdpAddressLiteral(host), host).toBeNull();
    }
  });

  it("keeps the address the name was checked against on the node a ticket is issued and claimed for", async () => {
    db.server.findFirst.mockResolvedValue(named);
    mocks.resolve.mockResolvedValue([{ address: "10.1.2.3" }]);
    const target = await getRdpServer("w1", ADMIN);
    expect(target).toMatchObject({ host: "win.corp.example", resolvedAddress: "10.1.2.3" });
    expect(mocks.resolve).toHaveBeenCalledTimes(1);
    // A node on a literal is the row itself: nothing to resolve, nothing added.
    const literal = { ...named, host: "10.20.0.5", rdpIgnoreCertificate: false };
    db.server.findFirst.mockResolvedValue(literal);
    await expect(getRdpServer("w1", ADMIN)).resolves.toBe(literal);
    expect(mocks.resolve).toHaveBeenCalledTimes(1);
    // The check of a running desktop looks nothing up and carries no address: its connection is made.
    db.server.findFirst.mockResolvedValue(named);
    await expect(getRdpServer("w1", ADMIN, { resolveHost: false })).resolves.toBe(named);
    expect(mocks.resolve).toHaveBeenCalledTimes(1);
  });

  it("hands the claim of a ticket the address resolved at that claim, the one lookup of the connection", async () => {
    process.env.SSH_WS_ALLOWED_ORIGINS = "https://hub.example";
    const session = { userId: "user", roles: ["admin"], currentTeamId: "team" } as never;
    const token = "a".repeat(43);
    db.server.findFirst.mockResolvedValue(named);
    db.rdpTicket.findUnique.mockResolvedValue({
      hash: hashRdpValue(token), userId: "user", serverId: "w1", teamId: "team", sessionHash: hashRdpValue("cookie"), origin: "https://hub.example",
      endpointHash: rdpEndpointHash(named as never), expiresAt: new Date(Date.now() + 30_000),
    });
    db.rdpTicket.deleteMany.mockResolvedValue({ count: 1 });
    // The name answered the ticket's issue with one address and answers its claim with another: the claim's is kept.
    mocks.resolve.mockResolvedValueOnce([{ address: "10.7.7.7" }]);
    const claimed = await consumeRdpTicket(token, session, "cookie", "https://hub.example");
    expect(claimed).toMatchObject({ host: "win.corp.example", resolvedAddress: "10.7.7.7" });
    expect(mocks.resolve).toHaveBeenCalledTimes(1);
    // A name that rebinds to the hub between issue and claim is refused at the claim, and the ticket is not spent.
    db.rdpTicket.deleteMany.mockClear();
    mocks.resolve.mockResolvedValueOnce([{ address: "127.0.0.1" }]);
    await expect(consumeRdpTicket(token, session, "cookie", "https://hub.example")).rejects.toThrow(serviceT("backend.rdp.hostNotAllowed"));
    expect(db.rdpTicket.deleteMany).not.toHaveBeenCalled();
  });

  it("asks a named node for a pinned certificate or an explicit decision not to verify it", async () => {
    expect(() => assertRdpNameCertificatePolicy({ rdpCertificateSha256: null, rdpIgnoreCertificate: false })).toThrow(serviceT("backend.rdp.hostNameNeedsCertificate"));
    expect(() => assertRdpNameCertificatePolicy({ rdpCertificateSha256: "", rdpIgnoreCertificate: null })).toThrow(serviceT("backend.rdp.hostNameNeedsCertificate"));
    expect(() => assertRdpNameCertificatePolicy({ rdpCertificateSha256: "ab".repeat(32), rdpIgnoreCertificate: false })).not.toThrow();
    expect(() => assertRdpNameCertificatePolicy({ rdpCertificateSha256: null, rdpIgnoreCertificate: true })).not.toThrow();

    // The gateway can no longer match the certificate's name (it dials the address): said before a ticket exists.
    mocks.resolve.mockResolvedValue([{ address: "10.1.2.3" }]);
    db.server.findFirst.mockResolvedValue({ ...named, rdpIgnoreCertificate: false });
    await expect(getRdpServer("w1", ADMIN)).rejects.toMatchObject({ message: serviceT("backend.rdp.hostNameNeedsCertificate"), status: 422 });
    // A name that does not resolve is still said as that, first.
    mocks.resolve.mockRejectedValueOnce(new Error("EAI_AGAIN"));
    await expect(getRdpServer("w1", ADMIN)).rejects.toThrow(serviceT("backend.rdp.hostUnresolvable", { host: "win.corp.example" }));
    // A pinned fingerprint is enough where the gateway enforces pins.
    process.env.RDP_EXCLUSIVE_PIN_GATEWAY = "true";
    db.server.findFirst.mockResolvedValue({ ...named, rdpIgnoreCertificate: false, rdpCertificateSha256: "ab".repeat(32) });
    await expect(getRdpServer("w1", ADMIN)).resolves.toMatchObject({ resolvedAddress: "10.1.2.3" });
    // A node on a literal keeps the gateway's own verification: nothing more is asked of it.
    db.server.findFirst.mockResolvedValue({ ...named, host: "10.20.0.5", rdpIgnoreCertificate: false, rdpCertificateSha256: null });
    await expect(getRdpServer("w1", ADMIN)).resolves.toMatchObject({ host: "10.20.0.5" });
    for (const locale of ["zh", "en"] as const) {
      expect(serviceT("backend.rdp.hostNameNeedsCertificate", locale)).not.toBe("backend.rdp.hostNameNeedsCertificate");
    }
  });
});
