/** @vitest-environment node */
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import type { SessionPayload } from "@/lib/auth/session";

const mocks = vi.hoisted(() => ({ pin: null as unknown, serverFindUnique: vi.fn() }));
vi.mock("../agent/native-release-pin", () => ({ get NATIVE_AGENT_PIN() { return mocks.pin; } }));
vi.mock("@/lib/concurrency/advisory-lock", () => ({ acquireAdvisoryLock: async () => async () => {} }));
vi.mock("@/lib/auth/audit-log", () => ({ writeAuditLog: vi.fn() }));
vi.mock("@/lib/db", () => {
  const client = {
    server: { findUnique: mocks.serverFindUnique },
    agentInstallSlot: { deleteMany: async () => ({ count: 0 }), upsert: async () => ({ id: "slot", updatedAt: new Date() }) },
    $queryRaw: async () => [],
  };
  return { prisma: { ...client, $transaction: (work: (tx: typeof client) => unknown) => work(client) } };
});
vi.mock("@/lib/config/env", () => ({ config: { auth: { secret: "test-only-proof-key" }, app: { baseUrl: "https://hub.example.com" } } }));

import { buildNativeWindowsAgentInstaller, prepareNativeWindowsAgentInstall } from "../agent/native-windows-install";

const HUB = "https://hub.example.com";
const TOKEN = "vca_win_unified-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJK";
const dir = process.platform === "win32" ? mkdtempSync(join(tmpdir(), "vch-native-agent-")) : "";
const program = randomBytes(4096);
const pinFor = (bytes: Buffer) => ({
  tag: "v9.8.7",
  windows: {
    amd64: { name: "vch-agent-windows-amd64.exe", size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") },
    arm64: { name: "vch-agent-windows-arm64.exe", size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") },
  },
});

const POWERSHELL = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File"];
function childEnv(env: Record<string, string>) {
  const { VCH_AGENT_EXE: _unset, ...inherited } = process.env;
  return { ...inherited, ...env };
}

function powershell(file: string, env: Record<string, string> = {}) {
  return spawnSync("powershell.exe", [...POWERSHELL, file], { encoding: "utf8", timeout: 60_000, env: childEnv(env) });
}

/** For a part that talks to a server in this process, whose event loop spawnSync would block. */
async function powershellAsync(file: string, env: Record<string, string> = {}) {
  const child = spawn("powershell.exe", [...POWERSHELL, file], { env: childEnv(env) });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", chunk => { stdout += chunk; });
  child.stderr.on("data", chunk => { stderr += chunk; });
  const [status] = await once(child, "close") as [number | null];
  return { status, stdout: stdout.trim(), stderr: stderr.replace(/\s+/g, " ") };
}

/** PowerShell's own parser: any syntax error in what the hub generates. */
function parseErrors(name: string, script: string) {
  const file = join(dir, `${name}.ps1`);
  writeFileSync(file, script, "utf8");
  const check = join(dir, `parse-${name}.ps1`);
  writeFileSync(check, `$errors = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${file}', [ref]$null, [ref]$errors); $errors | ForEach-Object { $_.Message }`, "utf8");
  const result = powershell(check);
  expect(result.status, result.error?.message ?? result.stderr).toBe(0);
  return `${result.stdout}${result.stderr}`.trim();
}

type Part = { before?: string[]; after?: string[]; env?: Record<string, string>; edit?: (part: string) => string };

/** The installer from `start` up to `end`, run on its own: these parts read and check, and change nothing on the host. */
function writePart(name: string, start: string, end: string, { before = [], after = [], edit = part => part }: Part) {
  const script = buildNativeWindowsAgentInstaller(HUB)!;
  expect(script.indexOf(start)).toBeGreaterThanOrEqual(0);
  expect(script.indexOf(end)).toBeGreaterThan(script.indexOf(start));
  const file = join(dir, `${name}.ps1`);
  const part = edit(script.slice(script.indexOf(start), script.indexOf(end)));
  writeFileSync(file, ["$ErrorActionPreference = 'Stop'", `$Token = '${TOKEN}'`, ...before, part, ...after].join("\n"), "utf8");
  return file;
}

/** The installer from `start` up to `end`, run on its own: these parts read and check, and change nothing on the host. */
function runPart(name: string, start: string, end: string, part: Part = {}) {
  const result = powershell(writePart(name, start, end, part), part.env);
  return { ...result, stdout: result.stdout.trim(), stderr: result.stderr.replace(/\s+/g, " ") };
}
const VERIFY = ["$version = ", "$mutex = [Threading.Mutex]"] as const;
const verify = (name: string, env: Record<string, string>) => runPart(name, ...VERIFY, { env });

// Only Windows has Windows PowerShell; CI's test-windows job runs these.
describe.skipIf(process.platform !== "win32")("native Windows Agent installer in Windows PowerShell", () => {
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("generates an installer and install command that parse", async () => {
    mocks.pin = pinFor(program);
    mocks.serverFindUnique.mockResolvedValueOnce({ id: "win", operatingSystem: "WINDOWS", managementMode: "AGENT", enabled: true, teamId: null });
    const session: SessionPayload = { userId: "u", username: "u", currentTeamId: null, roles: ["admin"], permissions: ["server:write"], mustChangePassword: false };
    const { installCommand } = await prepareNativeWindowsAgentInstall("win", session, null);
    expect(parseErrors("native-installer", buildNativeWindowsAgentInstaller(HUB)!)).toBe("");
    expect(parseErrors("native-install-command", installCommand)).toBe("");
  }, 60_000);

  it("refuses a PowerShell without elevation before it reads anything", () => {
    mocks.pin = pinFor(program);
    const elevated = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "([Security.Principal.WindowsPrincipal] [Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)"], { encoding: "utf8", timeout: 60_000 });
    expect(elevated.stdout.trim()).toMatch(/^(True|False)$/);
    // An elevated runner would go on to replace this host's Agent: only the refusal is ever run.
    if (elevated.stdout.trim() === "True") return;
    const result = runPart("elevation", "$principal = ", "$version = ");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("requires an elevated (Administrator) PowerShell");
  }, 60_000);

  it("installs from a local copy only when it matches the pinned size and SHA-256", () => {
    mocks.pin = pinFor(program);
    const good = join(dir, "vch-agent-good.exe");
    writeFileSync(good, program);
    expect(verify("local-good", { VCH_AGENT_EXE: good })).toMatchObject({ status: 0, stdout: "" });

    const tampered = join(dir, "vch-agent-tampered.exe");
    writeFileSync(tampered, Buffer.concat([program.subarray(0, -1), Buffer.from([program.at(-1)! ^ 1])]));
    const mismatch = verify("local-tampered", { VCH_AGENT_EXE: tampered });
    expect(mismatch.status).toBe(1);
    expect(mismatch.stderr).toContain("is not the vch-agent build this hub pins (vch-agent/9.8.7, 4096 bytes, SHA-256");
    expect(mismatch.stderr).toContain("Nothing was changed.");

    const short = join(dir, "vch-agent-short.exe");
    writeFileSync(short, program.subarray(1));
    const truncated = verify("local-short", { VCH_AGENT_EXE: short });
    expect(truncated.status).toBe(1);
    expect(truncated.stderr).toContain(`Could not read vch-agent from ${short} (it has 4095 bytes). Nothing was changed.`);
    expect(truncated.stderr).toContain("set $env:VCH_AGENT_EXE to its full path");
  }, 60_000);

  it("downloads exactly the pinned size and refuses more or less", async () => {
    mocks.pin = pinFor(program);
    let body = program;
    const server = createServer((_request, response) => { response.writeHead(200, { "Content-Type": "application/octet-stream" }); response.end(body); });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/vch-agent-windows-amd64.exe`;
    const local = (part: string) => part.replaceAll("https://github.com/whrkhldsb-star/VControlHub/releases/download/v9.8.7/vch-agent-windows-amd64.exe", url);
    try {
      const download = (name: string) => powershellAsync(writePart(name, ...VERIFY, { edit: local }));
      expect(await download("download-good")).toMatchObject({ status: 0, stdout: `Downloading ${url}` });
      body = Buffer.concat([program, Buffer.from([0])]);
      const longer = await download("download-longer");
      expect(longer.status).toBe(1);
      expect(longer.stderr).toContain(`Could not read vch-agent from ${url} (its size differs from the pinned build). Nothing was changed.`);
      body = program.subarray(1);
      expect((await download("download-shorter")).stderr).toContain("its size differs from the pinned build");
    } finally {
      server.close();
    }
  }, 60_000);

  it("refuses a processor it has no build for", () => {
    mocks.pin = pinFor(program);
    const result = runPart("architecture", "$version = ", "# Read the program", { env: { PROCESSOR_ARCHITECTURE: "x86" } });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("this PowerShell reports x86. Run the command in 64-bit Windows PowerShell.");
  }, 60_000);

  it("asks the hub for the handover with the credential it was given and the pinned build", () => {
    mocks.pin = pinFor(program);
    const result = runPart("handover", "# Wait until the hub hands this credential over", "\ntry {\n$dir = Join-Path $env:ProgramData", {
      before: [
        "$script:requests = New-Object System.Collections.Generic.List[string]",
        "function Start-Sleep { }",
        "function Invoke-RestMethod {",
        "  param([switch]$UseBasicParsing, [string]$Method, [string]$Uri, [hashtable]$Headers, [string]$ContentType, [int]$TimeoutSec, [string]$Body)",
        "  $script:requests.Add($Method + ' ' + $Uri + ' ' + $Headers.Authorization + ' ' + $Body)",
        "  return @{ drained = $true }",
        "}",
      ],
      after: ["$script:requests | ForEach-Object { Write-Output $_ }"],
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(`Post ${HUB}/api/agent/v1/poll Bearer ${TOKEN} {"version":"vch-agent/9.8.7","stopping":true,"installDrain":true}`);
  }, 60_000);

  it("takes the pasted line, credential included, out of the PowerShell history once the Agent runs", () => {
    mocks.pin = pinFor(program);
    const history = join(dir, "ConsoleHost_history.txt");
    writeFileSync(history, ["Get-Service", `& ([scriptblock]::Create((irm https://hub/bootstrap))) '${TOKEN}'`, "hostname", ""].join("\r\n"), "utf8");
    const result = runPart("history", "try {\n  $historyPath = ", "Write-Output ('VControlHub native Agent ", {
      edit: part => part.replace("(Get-PSReadLineOption).HistorySavePath", `'${history}'`),
    });
    expect(result.status, result.stderr).toBe(0);
    const kept = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `[IO.File]::ReadAllLines('${history}') -join '|'`], { encoding: "utf8", timeout: 60_000 });
    expect(kept.stdout.trim()).toBe("Get-Service|hostname");
  }, 60_000);
});
