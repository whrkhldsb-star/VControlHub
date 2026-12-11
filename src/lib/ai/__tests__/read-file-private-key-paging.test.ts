/**
 * Fable UX audit, final closeout (half 1) — regression tests for the findings of the last review round.
 *
 *   FR1-P1-1  a quote inside a shell comment hid the following lines from the risk classifier
 *   FR1-P1-2  a loopback `curl -w '%output{FILE}...'` wrote any file and was classified medium
 *   FR1-P2-1  guacd resolved a platform node's host name a second time, after the address check
 *   FR1-P2-2  a `read_file` page that starts inside a PEM block returned the key's base64
 *   minor     an id prefix of 1–3 characters skipped the hub host's Docker self-protection
 *   minor     a failed transfer pre-check left no retry and hid the old file Agent confirmation
 *   follow-up the SSH panel's own close button ended a connected shell with nobody asked
 *   follow-up an imported Windows node was not held to the address rule of a remote desktop
 *   follow-up the orphaned `backend.server.duplicateHost` text
 */
import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  server: { findFirst: vi.fn() },
  rdpTicket: { findUnique: vi.fn(), deleteMany: vi.fn(), create: vi.fn() },
}));
const mocks = vi.hoisted(() => ({ resolve: vi.fn(), csrf: vi.fn(), refresh: vi.fn() }));

vi.mock("@/lib/db", () => ({ prisma: db }));
vi.mock("@/lib/security/outbound-dns", () => ({ resolveOutboundAddresses: mocks.resolve, normalizedHostname: (host: string) => host }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: mocks.refresh, push: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
import { buildCommand, parseReadFileOutput } from "@/lib/ai/hosted-command-builder";

beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/* ── FR1-P2-2 read_file and private keys ────────────────────────── */

describe("FR1-P2-2 · read_file withholds a private key from whatever line the page starts", () => {
  const command = buildCommand("read_file", { filePath: "/srv/app/notes.txt" })!;
  const program = command.slice(command.lastIndexOf(" python3 -I -c '") + " python3 -I -c '".length, command.lastIndexOf("' 1 1000 0 12000")).replace(/'\\''/g, "'");
  const python = ["python3", "python"].find((bin) => spawnSync(bin, ["-I", "--version"], { timeout: 15_000 }).status === 0);
  const read = (content: string, args: number[]) => {
    const root = mkdtempSync(join(tmpdir(), "vch-closeout-read-"));
    writeFileSync(join(root, "input.txt"), content);
    const fd = openSync(join(root, "input.txt"), "r");
    try {
      const result = spawnSync(python!, ["-I", "-c", program, ...args.map(String)], { stdio: [fd, "pipe", "pipe"], encoding: "utf8", timeout: 30_000 });
      expect(result.stderr).toBe("");
      return parseReadFileOutput(result.stdout);
    } finally {
      closeSync(fd);
      rmSync(root, { recursive: true, force: true });
    }
  };
  const key = Array.from({ length: 12 }, (_, i) => `SECRETKEYMATERIAL${i}AAAAB3NzaC1yc2EAAAADAQABAAABgQC`);
  const file = ["user=deploy", "-----BEGIN RSA PRIVATE KEY-----", ...key, "-----END RSA PRIVATE KEY-----", "port=22"].join("\n") + "\n";

  it("follows the block on the host, in the program that is sent", () => {
    expect(program).toContain("[REDACTED PRIVATE KEY]");
    expect(program).toMatch(/-----BEGIN[\s\S]*PRIVATE KEY-----/);
    // The whole command still fits what a command may take.
    expect(command.length).toBeLessThan(10_000);
  });

  it.skipIf(!python)("prints no key bytes for any start line or tail inside the block", () => {
    for (let start = 1; start <= 16; start += 1) {
      const page = read(file, [start, 1000, 0, 12000]);
      expect(page.content, `start ${start}`).not.toMatch(/SECRETKEYMATERIAL|PRIVATE KEY-----/);
      expect(page.meta, `start ${start}`).toMatchObject({ startLine: start, endLine: 16, totalLines: 16 });
      expect(page.content.endsWith("port=22\n"), `start ${start}`).toBe(true);
    }
    for (let tail = 1; tail <= 16; tail += 1) {
      expect(read(file, [1, 1000, tail, 12000]).content, `tail ${tail}`).not.toMatch(/SECRETKEYMATERIAL|PRIVATE KEY-----/);
    }
    // Line numbers stay those of the file: one placeholder per withheld line.
    const middle = read(file, [5, 3, 0, 12000]);
    expect(middle).toMatchObject({ content: "[REDACTED PRIVATE KEY]\n".repeat(3), meta: { startLine: 5, endLine: 7, moreBefore: true, moreAfter: true } });
    expect(read(file, [1, 1000, 0, 12000]).content.split("\n").slice(0, 2)).toEqual(["user=deploy", "[REDACTED PRIVATE KEY]"]);
  });
});
