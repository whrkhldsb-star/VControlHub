/** @vitest-environment node */
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ pin: null as unknown }));
vi.mock("../agent/native-release-pin", () => ({ get NATIVE_AGENT_PIN() { return mocks.pin; } }));
vi.mock("@/lib/db", () => ({ prisma: {} }));
vi.mock("@/lib/config/env", () => ({ config: { auth: { secret: "test-only-proof-key" }, app: { baseUrl: "https://hub.example.com" } } }));

import { windowsAgentSelfRemoval } from "../agent-lifecycle-scripts";
import { nativeAgentPin, nativeWindowsAgentRelease } from "../agent/native-release";
import { buildNativeWindowsAgentInstaller } from "../agent/native-windows-install";

const HUB = "https://hub.example.com";
const PIN = {
  tag: "v9.8.7",
  windows: {
    amd64: { name: "vch-agent-windows-amd64.exe", size: 4096, sha256: "a".repeat(64) },
    arm64: { name: "vch-agent-windows-arm64.exe", size: 8192, sha256: "b".repeat(64) },
  },
};

function installer() {
  mocks.pin = PIN;
  const script = buildNativeWindowsAgentInstaller(HUB);
  expect(script).toEqual(expect.any(String));
  return script!;
}

describe("native Windows Agent release pin", () => {
  it("offers no native install while the pin is empty", () => {
    mocks.pin = null;
    expect(nativeWindowsAgentRelease()).toBeNull();
    expect(buildNativeWindowsAgentInstaller(HUB)).toBeNull();
  });

  it("downloads each build from the pinned release and expects the version the release workflow builds into it", () => {
    mocks.pin = PIN;
    expect(nativeWindowsAgentRelease()).toEqual({
      tag: "v9.8.7",
      version: "vch-agent/9.8.7",
      programs: {
        amd64: { ...PIN.windows.amd64, url: "https://github.com/whrkhldsb-star/VControlHub/releases/download/v9.8.7/vch-agent-windows-amd64.exe" },
        arm64: { ...PIN.windows.arm64, url: "https://github.com/whrkhldsb-star/VControlHub/releases/download/v9.8.7/vch-agent-windows-arm64.exe" },
      },
    });
  });

  it.each([
    ["another file", { ...PIN, windows: { ...PIN.windows, amd64: { ...PIN.windows.amd64, name: "../evil.exe" } } }],
    ["a malformed digest", { ...PIN, windows: { ...PIN.windows, arm64: { ...PIN.windows.arm64, sha256: "B".repeat(64) } } }],
    ["no size", { ...PIN, windows: { ...PIN.windows, arm64: { ...PIN.windows.arm64, size: 0 } } }],
    ["a tag outside the release workflow", { ...PIN, tag: "latest" }],
    ["one architecture only", { ...PIN, windows: { amd64: PIN.windows.amd64 } }],
  ])("refuses a pin with %s", (_case, pin) => {
    expect(nativeAgentPin.safeParse(pin).success).toBe(false);
    mocks.pin = pin;
    expect(() => nativeWindowsAgentRelease()).toThrow();
  });
});

describe("native Windows Agent installer", () => {
  it("refuses a hub the Agent would not connect to", () => {
    mocks.pin = PIN;
    expect(buildNativeWindowsAgentInstaller("http://127.0.0.1:3300")).toBeNull();
    expect(buildNativeWindowsAgentInstaller("https://hub.example.com/console")).toBeNull();
  });

  it("takes the credential as its argument, so the text the hub serves never holds one", () => {
    const script = installer();
    expect(script.split("\n").find(line => !line.startsWith("#"))).toBe("param([string]$Token)");
    expect(script.match(/vca_\w+/g)).toEqual(["vca_CREDENTIAL_SLOT", "vca_CREDENTIAL_SLOT"]);
    expect(script).toContain("$hubHeaders = @{ Authorization = ('Bearer ' + $Token) }");
    expect(script).toContain(".Replace('vca_CREDENTIAL_SLOT', $Token))");
    expect(script).toContain("\"control\": {\n    \"token\": \"vca_CREDENTIAL_SLOT\"\n  }");
    expect(script).toContain('"hub": "https://hub.example.com"');
  });

  it("checks elevation, architecture and the program against the pin before it asks the hub for the handover", () => {
    const script = installer();
    expect(script).toContain("amd64 = @{ url = 'https://github.com/whrkhldsb-star/VControlHub/releases/download/v9.8.7/vch-agent-windows-amd64.exe'; size = 4096; sha256 = '" + "a".repeat(64) + "' }");
    expect(script).toContain("arm64 = @{ url = 'https://github.com/whrkhldsb-star/VControlHub/releases/download/v9.8.7/vch-agent-windows-arm64.exe'; size = 8192; sha256 = '" + "b".repeat(64) + "' }");
    const order = [
      "IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)",
      "$env:PROCESSOR_ARCHITECTURE",
      "$env:VCH_AGENT_EXE",
      "$sha.ComputeHash($bytes)",
      "Global\\VControlHubAgentLifecycle",
      "$hubPoll = \"https://hub.example.com/api/agent/v1/poll\"",
      "Stop-ScheduledTask -TaskName $name",
      "[IO.File]::WriteAllBytes($binary, $bytes)",
      "Register-ScheduledTask -TaskName $taskName",
      "Start-ScheduledTask -TaskName $taskName",
      "$state = (Get-ScheduledTask -TaskName $taskName",
    ].map(marker => script.indexOf(marker));
    expect(order.every(index => index >= 0)).toBe(true);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(script).toContain(`-Body '{"version":"vch-agent/9.8.7","stopping":true,"installDrain":true}'`);
  });

  it("restricts each file before it holds the program or the credential", () => {
    const script = installer();
    const created = script.indexOf("[IO.File]::Open($path, [IO.FileMode]::CreateNew).Dispose()");
    const restricted = script.indexOf("Protect-AgentPath $path $false");
    expect(created).toBeGreaterThan(script.indexOf("Protect-AgentPath $dir $true"));
    expect(restricted).toBeGreaterThan(created);
    expect(script.indexOf("WriteAllBytes($binary")).toBeGreaterThan(restricted);
    expect(script.indexOf("WriteAllText($config")).toBeGreaterThan(restricted);
  });

  it("registers only vch-agent, with no update helpers and no credential on its command line", () => {
    const script = installer();
    expect(script).toContain("$arguments = '-config \"' + $config + '\"'");
    expect(script).toContain("Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -User 'SYSTEM' -RunLevel Highest -Force");
    expect(script).not.toMatch(/-apply-update|-recover-update|-allow-insecure-http|Register-ScheduledTask -TaskName 'vch-agent-(update|recover)'/);
  });

  it("replaces either Agent generation and leaves the state only SYSTEM can open to the Agent", () => {
    const script = installer();
    expect(script).toContain("'vch-agent','VControlHub-Agent','VControlHubAgent')");
    expect(script).toContain("\"$dir\\agent.ps1\"");
    expect(script).toContain("$stamp = Join-Path $dir 'install-id'");
    expect(script).not.toContain(".state')");
    // The deferred removal runs as SYSTEM and still removes the state directory.
    const removal = windowsAgentSelfRemoval("VControlHubAgent", "a".repeat(64), true);
    const child = Buffer.from(/-EncodedCommand ([A-Za-z0-9+/=]+)/.exec(removal)![1]!, "base64").toString("utf16le");
    expect(child).toContain("Remove-Item -LiteralPath ($config + '.state') -Force -Recurse");
    expect(child.indexOf("Unregister-ScheduledTask -TaskName $name")).toBeLessThan(child.indexOf(".state') -Force -Recurse"));
  });
});
