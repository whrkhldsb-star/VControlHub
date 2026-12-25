import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("next/cache", () => ({ revalidatePath: vi.fn() }));

import { isLocalHostLiteral } from "../host-address";
import { serializeDate } from "../service-internals";

describe("small helpers", () => {
  it.each([
    ["127.0.0.1", true],
    ["localhost", true],
    ["LOCALHOST", true],
    ["::1", true],
    ["0.0.0.0", true],
    ["  127.0.0.1  ", true],
    ["203.0.113.10", false],
    // Full 127.0.0.0/8 loopback block and IPv4-mapped/compatible loopback forms
    // must all be treated as local host literals so non-admin customers cannot
    // bypass the hub-host guard.
    ["127.0.0.2", true],
    ["::ffff:7f00:1", true],
    ["::7f00:1", true],
    ["169.254.169.254", true],
    ["fd00:ec2::254", true],
    ["fe80::1", true],
    // Non-local special ranges (NAT64, 6to4, RFC1918, benchmarking) must NOT be
    // misclassified as local hub filesystem nodes when admins register VPS hosts.
    ["64:ff9b::cb00:7101", false],
    ["2002:cb00:7101::1", false],
    ["198.18.0.1", false],
    ["10.0.0.5", false],
    ["localhost.evil.test", false],
  ])("isLocalHostLiteral(%s) === %s", (host, expected) => {
    expect(isLocalHostLiteral(host)).toBe(expected);
  });

  it("serializes a Date but passes a string through unchanged", () => {
    expect(serializeDate(new Date("2026-08-31T00:00:00.000Z"))).toBe("2026-08-31T00:00:00.000Z");
    expect(serializeDate("already-a-string")).toBe("already-a-string");
  });

});
