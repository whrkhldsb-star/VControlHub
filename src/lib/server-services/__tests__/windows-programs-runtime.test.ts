// @vitest-environment node
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { encodePowerShellProgram } from "@/lib/command/template-command";
import { plainPowerShellErrors } from "@/lib/text/powershell-errors";
import { buildServiceCommand } from "../commands";
import { parseWindowsWatch, windowsWatchScript } from "../watch-program";
import { parseWindowsServices, WINDOWS_LIST_SCRIPT, windowsLogScript } from "../windows";

/** As the Agent runs it: under cmd.exe, which takes 8,191 characters. */
const run = (script: string) => runCommand(encodePowerShellProgram(script));
function runCommand(command: string) {
  expect(command.length).toBeLessThan(8_100);
  return spawnSync("cmd.exe", ["/d", "/s", "/c", `"chcp 65001 >nul & ${command}"`], { encoding: "utf8", windowsVerbatimArguments: true, timeout: 100_000, maxBuffer: 1 << 26 });
}

// Only Windows has Windows PowerShell; CI's test-windows job runs these.
describe.skipIf(process.platform !== "win32")("the programs that read a Windows server's services, in Windows PowerShell", () => {
  it("lists the services and reads named ones, one of which is not there", () => {
    const services = parseWindowsServices(run(WINDOWS_LIST_SCRIPT).stdout);
    expect(services?.find((service) => service.name === "EventLog")).toMatchObject({ state: "running", startup: "boot" });
    expect(parseWindowsWatch(run(windowsWatchScript(["EventLog", "No Such $ervice (1)"])).stdout, ["EventLog", "No Such $ervice (1)"])).toEqual([
      { name: "EventLog", state: "running", exitCode: null, since: expect.any(String) },
      { name: "No Such $ervice (1)", state: "gone", exitCode: null, since: null },
    ]);
  }, 120_000);

  it("reads a service's log, and says so when there is no such service", () => {
    const log = run(windowsLogScript("Spooler"));
    expect(log.status, log.stderr).toBe(0);
    expect(log.stdout).toMatch(/^== System \/ Service Control Manager ==/);
    expect(log.stdout).toContain("== Application / Spooler ==");
    expect(run(windowsLogScript("No Such $ervice (1)")).status).not.toBe(0);
  }, 120_000);

  it("says in words why a service could not be changed", () => {
    const stop = runCommand(buildServiceCommand({ operatingSystem: "WINDOWS", osDialect: null, username: "" }, "stop", "NoSuchService1").command);
    expect(stop.status).not.toBe(0);
    // The page and the task center show the first line of it.
    expect(plainPowerShellErrors(stop.stderr).split("\n")[0]).toMatch(/^Stop-Service : .*NoSuchService1/);
  }, 120_000);

  it("fits the command line with the longest names in use", () => {
    expect(encodePowerShellProgram(windowsLogScript("V".repeat(200))).length).toBeLessThan(8_100);
  });
});
