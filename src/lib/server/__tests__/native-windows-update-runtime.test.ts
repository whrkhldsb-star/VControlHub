/** @vitest-environment node */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ prisma: {} }));

import { nativeAgentUpdateCommand, nativeAgentUpdateScript } from "../agent/native-update";
import { NATIVE_AGENT_DOWNLOADS } from "../agent/native-release";

const HUB = "https://hub.example.com";
const TOKEN = "vca_win_unified-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJK";
const program = Buffer.from("the next build");
const releaseOf = (bytes: Buffer) => {
  const build = (arch: string) => ({ name: `vch-agent-windows-${arch}.exe`, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex"), url: `${NATIVE_AGENT_DOWNLOADS}v10.20.30/vch-agent-windows-${arch}.exe` });
  return { tag: "v10.20.30", version: "vch-agent/10.20.30", programs: { amd64: build("amd64"), arm64: build("arm64") } };
};

describe("the job that updates a native Windows Agent", () => {
  it("is one line cmd.exe accepts whole, without a credential", () => {
    const command = nativeAgentUpdateCommand(`https://${"a".repeat(60)}.${"b".repeat(60)}.example.com`, releaseOf(program));
    // The Agent puts `chcp 65001 >nul & ` before it; cmd.exe takes 8,191 characters.
    expect(command.length).toBeLessThan(8_100);
    expect(command).not.toMatch(/[\r\n%]/);
    const quoted = /^powershell\.exe [^"]+ -Command "([^"]*)"$/.exec(command)?.[1];
    expect(quoted).toContain("Start-ScheduledTask");
    expect(command).not.toContain("vca_");
  });
});

// Only Windows has Windows PowerShell and cmd.exe; CI's test-windows job runs these.
describe.skipIf(process.platform !== "win32")("updating a native Windows Agent in Windows PowerShell", () => {
  let root = "";
  let hub: Server;
  let origin = "";
  let reply: { status: number; body: string | Buffer };
  const polls: Array<{ authorization?: string; body: string }> = [];
  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), "vch-agent-update-"));
    hub = createServer((request, response) => {
      let body = "";
      request.on("data", chunk => { body += chunk; });
      request.on("end", () => {
        polls.push({ authorization: request.headers.authorization, body });
        response.writeHead(reply.status, { "Content-Type": Buffer.isBuffer(reply.body) ? "application/octet-stream" : "application/json" });
        response.end(reply.body);
      });
    });
    hub.listen(0, "127.0.0.1");
    await once(hub, "listening");
    origin = `http://127.0.0.1:${(hub.address() as AddressInfo).port}`;
  });
  afterEach(() => { polls.length = 0; });
  afterAll(() => { hub.close(); rmSync(root, { recursive: true, force: true }); });

  async function run(file: string, args: string[], env: Record<string, string>, verbatim = false) {
    // A shell may pass a variable on in capitals, and Node keeps the first of two spellings.
    const replaced = new Set(Object.keys(env).map(key => key.toUpperCase()));
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => !replaced.has(key.toUpperCase())));
    const child = spawn(file, args, { env: { ...inherited, ...env } as NodeJS.ProcessEnv, windowsVerbatimArguments: verbatim });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", chunk => { stdout += chunk; });
    child.stderr.on("data", chunk => { stderr += chunk; });
    const [status] = await once(child, "close") as [number | null];
    return { status, stdout: stdout.trim(), stderr: stderr.trim() };
  }
  function installed(name: string, agentConfig: object = {}) {
    const programFiles = join(root, name);
    const dir = join(programFiles, "VControlHub");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "vch-agent.exe"), "old build");
    writeFileSync(join(dir, "agent.json"), JSON.stringify({ version: 2, hub: HUB, control: { token: TOKEN }, ...agentConfig }));
    return { programFiles, dir };
  }

  describe("the job", () => {
    /** As the Agent runs it, with the task cmdlets replaced: nothing is registered on this host. */
    const job = (programFiles: string) => {
      const stubs = "function New-ScheduledTaskAction{param($Execute,$Argument)$Argument};function Register-ScheduledTask{param($TaskName,$Action,$User,$RunLevel,[switch]$Force)Write-Host ('registered '+$TaskName+' '+$User+' '+$Action)};function Start-ScheduledTask{param($TaskName)Write-Host ('started '+$TaskName)};";
      const command = nativeAgentUpdateCommand(HUB, releaseOf(program))
        .replaceAll(new RegExp(`${NATIVE_AGENT_DOWNLOADS}[^']+`, "g"), `${origin}/program.exe`)
        .replace(`-Command "`, `-Command "${stubs}`);
      return run("cmd.exe", ["/d", "/s", "/c", `"chcp 65001 >nul & ${command}"`], 
        // Windows sets a 64-bit process's ProgramFiles from ProgramW6432.
        { ProgramFiles: programFiles, ProgramW6432: programFiles }, true);
    };

    it("downloads and checks the pinned build, then hands over to a SYSTEM task", async () => {
      const { programFiles, dir } = installed("job");
      reply = { status: 200, body: program };
      const result = await job(programFiles);
      expect(result, result.stderr).toMatchObject({ status: 0, stderr: "" });
      expect(result.stdout.split(/\r?\n/)).toEqual([
        `registered VCH-AgentUpdate SYSTEM -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${join(dir, "update.ps1")}"`, "started VCH-AgentUpdate",
      ]);
      expect(readFileSync(join(dir, "vch-agent.next.exe"))).toEqual(program);
      expect(readFileSync(join(dir, "update.ps1"), "utf8")).toBe(nativeAgentUpdateScript(HUB, "vch-agent/10.20.30"));
      expect(readFileSync(join(dir, "vch-agent.exe"), "utf8")).toBe("old build");
    }, 60_000);

    it.each([
      ["the download is another file", Buffer.from("something else"), 200, "The download is not the build this hub pins."],
      ["the download fails", "gone", 404, "404"],
    ])("changes nothing and says why when %s", async (name, body, status, message) => {
      const { programFiles, dir } = installed(name);
      reply = { status, body };
      const result = await job(programFiles);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(message);
      expect(result.stdout).toBe("");
      expect(existsSync(join(dir, "update.ps1"))).toBe(false);
      expect(existsSync(join(dir, "vch-agent.next.exe"))).toBe(false);
    }, 60_000);
  });

  describe("the task", () => {
    /** The script with the task cmdlets replaced by a task that keeps running unless its program says otherwise. */
    async function task(name: string, next: string) {
      const { dir } = installed(name, { files: [{ root: "D:\\Backups" }] });
      writeFileSync(join(dir, "vch-agent.next.exe"), next);
      const stubs = [
        "function Start-Sleep { }",
        "function Note($text) { Write-Output $text | Out-Host }",
        "$global:state = 'Running'",
        "function Stop-ScheduledTask { param($TaskName, $TaskPath) $global:state = 'Ready'; Note ('stop ' + $TaskName) }",
        "function Start-ScheduledTask { param($TaskName, $TaskPath) $build = Get-Content -Raw (Join-Path $PSScriptRoot 'vch-agent.exe'); Note ('start ' + $build); $global:state = if ($build -eq 'broken build') { 'Ready' } else { 'Running' } }",
        "function Get-ScheduledTask { param($TaskName, $TaskPath) [pscustomobject]@{ State = $global:state } }",
        "function Unregister-ScheduledTask { param($TaskName, $TaskPath, [switch]$Confirm) Note ('unregister ' + $TaskName) }",
      ].join("\n");
      const file = join(dir, "update.ps1");
      writeFileSync(file, `${stubs}\n${nativeAgentUpdateScript(origin, "vch-agent/10.20.30")}`);
      const result = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file], {});
      const left = (path: string) => existsSync(join(dir, path));
      return {
        ...result, steps: result.stdout.split(/\r?\n/).filter(Boolean), build: readFileSync(join(dir, "vch-agent.exe"), "utf8"),
        leftovers: ["vch-agent.next.exe", "vch-agent.exe.prev", "update.ps1"].filter(left), config: JSON.parse(readFileSync(join(dir, "agent.json"), "utf8")),
      };
    }

    it("swaps the program once the hub paused the Agent, and leaves its settings alone", async () => {
      reply = { status: 200, body: `{"drained":true}` };
      const result = await task("swap", "new build");
      expect(result.status, result.stderr).toBe(0);
      expect(result).toMatchObject({
        steps: ["stop vch-agent", "start new build", "unregister VCH-AgentUpdate"], build: "new build", leftovers: [],
        config: { control: { token: TOKEN }, files: [{ root: "D:\\Backups" }] },
      });
      expect(polls).toEqual([{ authorization: `Bearer ${TOKEN}`, body: `{"version":"vch-agent/10.20.30","stopping":true,"installDrain":true}` }]);
    }, 60_000);

    it("puts the old program back when the new one does not keep running", async () => {
      reply = { status: 200, body: `{"drained":true}` };
      expect(await task("rollback", "broken build")).toMatchObject({
        steps: ["stop vch-agent", "start broken build", "stop vch-agent", "start old build", "unregister VCH-AgentUpdate"], build: "old build", leftovers: [],
      });
    }, 60_000);

    it("leaves the Agent running when the hub does not hand it over", async () => {
      reply = { status: 401, body: `{"error":"Unauthorized agent"}` };
      const result = await task("refused", "new build");
      expect(result.status).toBe(1);
      expect(result).toMatchObject({ steps: ["unregister VCH-AgentUpdate"], build: "old build", leftovers: [] });
    }, 60_000);
  });
});
