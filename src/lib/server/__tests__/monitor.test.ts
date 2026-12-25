import { beforeEach, describe, expect, it, vi } from "vitest";

const { execRemoteCommandMock, buildSshParamsFromServerMock, prismaMock } = vi.hoisted(() => ({
  execRemoteCommandMock: vi.fn(),
  buildSshParamsFromServerMock: vi.fn(),
  prismaMock: {
    server: {
      findUnique: vi.fn(),
    },
  },
}));

vi.mock("@/lib/db", () => ({ prisma: prismaMock }));
vi.mock("@/lib/ssh/client", () => ({
  execRemoteCommand: execRemoteCommandMock,
  buildSshParamsFromServer: buildSshParamsFromServerMock,
}));


vi.mock("@/lib/i18n/server-locale-cookie", () => ({
  getServerLocale: async () => "en" as const,
}));

import { collectServerMetrics, parseMonitorScriptOutput } from "../monitor";

describe("parseMonitorScriptOutput network section", () => {
  it("keeps unsafe NIC counters as decimal text before any float conversion", () => {
    const result = parseMonitorScriptOutput("===NET===\neth0 9007199254740991 9007199254740993");
    expect(result.network).toEqual([{ iface: "eth0", rxBytes: Number.MAX_SAFE_INTEGER, txBytes: "9007199254740993" }]);
  });

  it("reads the two counters from the end of the line, so an adapter name with spaces stays whole", () => {
    // Windows names: "Ethernet 2", "以太网 2", "vEthernet (WSL)". The first word was taken as the name and the
    // next as the received bytes, merging adapters that share a first word.
    const result = parseMonitorScriptOutput(["===NET===", "Ethernet 2 1234567890 987654321", "以太网 2 5 6", "vEthernet (WSL) 7 8", "eth0 100 200"].join("\n"));
    expect(result.network).toEqual([
      { iface: "Ethernet 2", rxBytes: 1234567890, txBytes: 987654321 },
      { iface: "以太网 2", rxBytes: 5, txBytes: 6 },
      { iface: "vEthernet (WSL)", rxBytes: 7, txBytes: 8 },
      { iface: "eth0", rxBytes: 100, txBytes: 200 },
    ]);
  });
});

describe("parseMonitorScriptOutput", () => {
  it("preserves missing CPU usage separately from a measured idle host", () => {
    const sample = (value: string) => parseMonitorScriptOutput(["===CPU===", "2", "0 0 0", value].join("\n")).cpu.usagePercent;
    for (const invalid of ["", "unavailable", "NaN", "0 0", "-1 10", "11 10", "101"]) expect(sample(invalid)).toBeNull();
    expect(sample("10 10")).toBe(0);
    expect(sample("0")).toBe(0);
  });
  it("parses compact agentless SSH monitor output", () => {
    const output = [
      "===CPU===",
      "4",
      "0.12 0.34 0.56 1/200 12345",
      "73 100",
      "===MEM===",
      "16000 6000 9000",
      "===SWAP===",
      "2048 512",
      "===DISK===",
      "40G 10G 25% /",
      "===LOAD===",
      "up 3 days, 2 users, load average: 0.12, 0.34, 0.56",
      "===NET===",
      "eth0 1234 5678",
    ].join("\n");

    const result = parseMonitorScriptOutput(output);

    expect(result.cpu).toEqual({ usagePercent: 27, cores: 4, loadAvg: [0.12, 0.34, 0.56] });
    expect(result.memory.usagePercent).toBe(37.5);
    expect(result.swapUsagePercent).toBe(25);
    expect(result.disk).toEqual([{ mount: "/", totalGb: "40G", usedGb: "10G", usagePercent: 25 }]);
    expect(result.network).toEqual([{ iface: "eth0", rxBytes: 1234, txBytes: 5678 }]);
  });

  it("tells a host without a load average from one that is idle", () => {
    const loadAvg = (line: string) => parseMonitorScriptOutput(["===CPU===", "2", line, "10 20"].join("\n")).cpu.loadAvg;
    expect(loadAvg("0 0 0")).toBeNull();
    expect(loadAvg("0.00 0.00 0.00 1/123 4567")).toEqual([0, 0, 0]);
  });

  it("omits swapUsagePercent when host has no swap", () => {
    const output = [
      "===CPU===",
      "2",
      "0.01 0.02 0.03 1/100 1",
      "90 100",
      "===MEM===",
      "8000 2000 6000",
      "===SWAP===",
      "0 0",
      "===DISK===",
      "20G 5G 25% /",
      "===LOAD===",
      "up 1 day, 1 user, load average: 0.01, 0.02, 0.03",
      "===NET===",
      "eth0 100 200",
    ].join("\n");

    const result = parseMonitorScriptOutput(output);
    expect(result.swapUsagePercent).toBeUndefined();
    // Output from an Agent installed before host facts existed.
    expect(result).not.toHaveProperty("system");
  });

  it("reads host facts after the network section without disturbing it", () => {
    const output = [
      "===CPU===", "2", "0.01 0.02 0.03 1/100 1", "90 100",
      "===MEM===", "8000 2000 6000",
      "===SWAP===", "0 0",
      "===DISK===", "20G 5G 25% /",
      "===LOAD===", "up 1 day, 1 user, load average: 0.01, 0.02, 0.03",
      "===NET===", "eth0 100 200",
      "===SYS===", "arch=aarch64", "kernel=6.8.0-1013-oracle", "os=Ubuntu 24.04.4 LTS", "cpu=Neoverse-N1", "virt=kvm", "procs=180", "tcp=31", "udp=4",
    ].join("\n");
    const result = parseMonitorScriptOutput(output);
    expect(result.network).toEqual([{ iface: "eth0", rxBytes: 100, txBytes: 200 }]);
    expect(result.system).toEqual({
      arch: "aarch64", kernel: "6.8.0-1013-oracle", os: "Ubuntu 24.04.4 LTS", cpuModel: "Neoverse-N1",
      virtualization: "kvm", processes: 180, tcpConnections: 31, udpConnections: 4,
    });
  });

  it.skipIf(process.platform === "win32")("runs the whole monitor script under a POSIX shell", async () => {
    const { execFileSync } = await import("node:child_process");
    const { MONITOR_SCRIPT } = await import("../monitor");
    const result = parseMonitorScriptOutput(execFileSync("/bin/sh", ["-c", MONITOR_SCRIPT], { encoding: "utf8" }));
    expect(result.cpu.cores).toBeGreaterThan(0);
    expect(result.system?.processes).toBeGreaterThan(0);
  });

  it.skipIf(process.platform === "win32")("still reports disks where df has no --output (BusyBox)", async () => {
    // The fallback sat behind `df --output … | tail || df -h | tail`: the pipeline's status is tail's, so it never
    // ran, and an Alpine host reported no disk at all (and so never raised a disk alert).
    const { execFileSync } = await import("node:child_process");
    const { chmodSync, mkdtempSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { MONITOR_SCRIPT } = await import("../monitor");
    const bin = mkdtempSync(join(tmpdir(), "vch-busybox-df-"));
    try {
      writeFileSync(join(bin, "df"), [
        "#!/bin/sh",
        'for arg in "$@"; do case "$arg" in --output*|-x) echo "df: unrecognized option: $arg" >&2; exit 1;; esac; done',
        "cat <<'ROWS'",
        "Filesystem                Size      Used Available Capacity Mounted on",
        "devtmpfs                 10.0M         0     10.0M   0% /dev",
        "/dev/vda2                24.5G      6.1G     17.1G  26% /",
        "tmpfs                   196.9M    252.0K    196.6M   0% /run",
        "/dev/vdb1               100.0G     91.0G      9.0G  91% /data",
        "ROWS",
        "",
      ].join("\n"));
      chmodSync(join(bin, "df"), 0o755);
      const stdout = execFileSync("/bin/sh", ["-c", MONITOR_SCRIPT], { encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } });
      expect(parseMonitorScriptOutput(stdout).disk).toEqual([
        { mount: "/", totalGb: "24.5G", usedGb: "6.1G", usagePercent: 26 },
        { mount: "/data", totalGb: "100.0G", usedGb: "91.0G", usagePercent: 91 },
      ]);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });
});

describe("parseMonitorScriptOutput with hostile uptime text", () => {
  it("stays fast on a long repeated 'up' run and keeps the reported uptime short", () => {
    const output = `===CPU===\n===LOAD===\n${"up ".repeat(21_000)}\n`;
    const started = Date.now();
    const result = parseMonitorScriptOutput(output);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(result.uptime.length).toBeLessThanOrEqual(300);
  });
});

describe("collectServerMetrics", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns an offline error instead of throwing when stored credentials cannot be decrypted", async () => {
    prismaMock.server.findUnique.mockResolvedValueOnce({
      id: "server_1",
      host: "203.0.113.10",
      port: 22,
      username: "root",
      enabled: true,
      password: "enc:v1:old-ciphertext",
      sshKeyId: null,
      sshKey: null,
    });
    buildSshParamsFromServerMock.mockRejectedValueOnce(new Error("Unsupported state or unable to authenticate data"));

    const result = await collectServerMetrics("server_1");

    expect(result).toEqual({
      serverId: "server_1",
      error: "Connection failed: Unsupported state or unable to authenticate data",
    });
    expect(execRemoteCommandMock).not.toHaveBeenCalled();
  });

  it("uses fresh Agent metrics without opening an SSH session", async () => {
    const raw = [
      "===CPU===", "2", "0.01 0.02 0.03 1/100 1", "10 100",
      "===MEM===", "8000 2000 6000", "===SWAP===", "0 0",
      "===DISK===", "20G 5G 25% /", "===LOAD===", "up 1 day, 1 user, load average: 0.01, 0.02, 0.03",
      "===NET===", "eth0 100 200",
    ].join("\n");
    prismaMock.server.findUnique.mockResolvedValueOnce({
      id: "server_agent",
      enabled: true,
      managementMode: "AGENT",
      agentMetricsRaw: raw,
      agentMetricsAt: new Date(),
    });

    const result = await collectServerMetrics("server_agent");

    expect(result).toMatchObject({ cpu: { usagePercent: 90 }, network: [{ iface: "eth0" }] });
    expect(execRemoteCommandMock).not.toHaveBeenCalled();
  });

  it("parses the Windows agent's ===SECTION=== payload (no loadavg, no users in uptime, drive-letter mounts)", async () => {
    // Exact shape emitted by buildAgentPowerShell's Get-AgentMetrics.
    const raw = [
      "===CPU===", "8", "0 0 0", "37.5 100",
      "===MEM===", "32695 20123 12572", "===SWAP===", "0 0",
      "===DISK===", "100G 50G 50 C:", "===LOAD===", "up 3 days, 2:07",
      "===NET===", "Ethernet 3212 1123",
    ].join("\n");
    prismaMock.server.findUnique.mockResolvedValueOnce({
      id: "server_win_agent",
      enabled: true,
      operatingSystem: "WINDOWS",
      managementMode: "AGENT",
      agentMetricsRaw: raw,
      agentMetricsAt: new Date(),
    });

    const result = await collectServerMetrics("server_win_agent");

    expect(result).toMatchObject({
      cpu: { usagePercent: 62.5, cores: 8, loadAvg: null },
      memory: { totalMb: 32695, usedMb: 20123, availableMb: 12572, usagePercent: 61.5 },
      disk: [{ mount: "C:", totalGb: "100G", usedGb: "50G", usagePercent: 50 }],
      network: [{ iface: "Ethernet", rxBytes: 3212, txBytes: 1123 }],
      uptime: "up 3 days, 2:07",
    });
    expect(execRemoteCommandMock).not.toHaveBeenCalled();
  });

  it("reports the agent as offline for a Windows AGENT node with stale metrics instead of attempting SSH", async () => {
    prismaMock.server.findUnique.mockResolvedValueOnce({
      id: "server_win_stale",
      enabled: true,
      operatingSystem: "WINDOWS",
      managementMode: "AGENT",
      agentMetricsRaw: "===CPU===",
      agentMetricsAt: new Date(Date.now() - 10 * 60_000),
    });

    const result = await collectServerMetrics("server_win_stale");

    // Windows has no SSH fallback channel; the error must say so rather than
    // surfacing buildSshParamsFromServer's "Linux only" rejection.
    expect(result).toEqual({
      serverId: "server_win_stale",
      error: "No recent Windows Agent metrics. Check the Agent installation and connection.",
    });
    expect(buildSshParamsFromServerMock).not.toHaveBeenCalled();
    expect(execRemoteCommandMock).not.toHaveBeenCalled();
  });

  it("keeps rejecting monitoring for DIRECT-mode Windows nodes (RDP only, no agent)", async () => {
    prismaMock.server.findUnique.mockResolvedValueOnce({
      id: "server_win_direct",
      enabled: true,
      operatingSystem: "WINDOWS",
      managementMode: "DIRECT",
    });

    const result = await collectServerMetrics("server_win_direct");

    expect(result).toEqual({ serverId: "server_win_direct", error: "This operation supports Linux servers only" });
    expect(buildSshParamsFromServerMock).not.toHaveBeenCalled();
  });

  it("reports metrics unavailable instead of a false-healthy all-zero reading when SSH output is truncated", async () => {
    prismaMock.server.findUnique.mockResolvedValueOnce({
      id: "server_trunc",
      host: "203.0.113.20",
      port: 22,
      username: "root",
      enabled: true,
      managementMode: "DIRECT",
      password: null,
      sshKeyId: null,
      sshKey: null,
    });
    buildSshParamsFromServerMock.mockResolvedValueOnce({ host: "203.0.113.20", port: 22, username: "root" });
    // SSH answered (exitCode 0) but the monitor payload was cut off — no
    // section markers, so every parse helper would fall back to 0.
    execRemoteCommandMock.mockResolvedValueOnce({ stdout: "bash: /proc: Permission denied", exitCode: 0 });

    const result = await collectServerMetrics("server_trunc");

    expect(result).toEqual({
      serverId: "server_trunc",
      // The login works: only the readings are missing, so this is not a server out of reach.
      connected: true,
      error: "Monitoring data unavailable (SSH reachable but no valid /proc metrics returned)",
    });
  });

  it("reports metrics unavailable when MemTotal parses to zero (unreadable /proc/meminfo)", async () => {
    prismaMock.server.findUnique.mockResolvedValueOnce({
      id: "server_nomem",
      host: "203.0.113.21",
      port: 22,
      username: "root",
      enabled: true,
      managementMode: "DIRECT",
      password: null,
      sshKeyId: null,
      sshKey: null,
    });
    buildSshParamsFromServerMock.mockResolvedValueOnce({ host: "203.0.113.21", port: 22, username: "root" });
    // Markers present but the MEM awk fallback fired (meminfo unreadable) →
    // totalMb 0. Do not fabricate a healthy 0% memory reading.
    const raw = [
      "===CPU===", "4", "0.1 0.2 0.3", "50 100",
      "===MEM===", "0 0 0", "===SWAP===", "0 0",
      "===DISK===", "40G 10G 25% /", "===LOAD===", "up 1 day, 1 user",
      "===NET===", "eth0 1 2",
    ].join("\n");
    execRemoteCommandMock.mockResolvedValueOnce({ stdout: raw, exitCode: 0 });

    const result = await collectServerMetrics("server_nomem");

    expect(result).toEqual({
      serverId: "server_nomem",
      // The login works: only the readings are missing, so this is not a server out of reach.
      connected: true,
      error: "Monitoring data unavailable (SSH reachable but no valid /proc metrics returned)",
    });
  });
});

describe.skipIf(process.platform === "win32")("monitor script CPU sample", () => {
  it("reports load over the sampling interval, not the average since boot", async () => {
    const { execFileSync } = await import("node:child_process");
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const { MONITOR_SCRIPT } = await import("../monitor");
    const dir = mkdtempSync(path.join(tmpdir(), "cpu-"));
    // Since boot: 90% idle. Over the interval: 100 of 200 ticks idle, 50% busy.
    const before = path.join(dir, "stat1");
    const after = path.join(dir, "stat2");
    writeFileSync(before, "cpu  500 0 400 9000 0 0 0 0 0 0\n");
    writeFileSync(after, "cpu  550 0 450 9100 0 0 0 0 0 0\n");
    const cpu = MONITOR_SCRIPT.slice(MONITOR_SCRIPT.indexOf('echo "===CPU==="'), MONITOR_SCRIPT.indexOf('echo "===MEM==="'));
    expect(cpu.split("/proc/stat")).toHaveLength(3);
    let read = 0;
    const script = cpu.replace(/\/proc\/stat/g, () => (read++ === 0 ? before : after)).replace("sleep 0.5 2>/dev/null || sleep 1", "true");
    const stdout = execFileSync("bash", ["-c", script], { encoding: "utf8" });
    expect(parseMonitorScriptOutput(stdout).cpu.usagePercent).toBe(50);
  });

  it("preserves exact jiffies past 2^31 without awk scientific-notation truncation", async () => {
    const { execFileSync } = await import("node:child_process");
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const { MONITOR_SCRIPT } = await import("../monitor");
    const dir = mkdtempSync(path.join(tmpdir(), "cpu-overflow-"));
    const before = path.join(dir, "stat1");
    const after = path.join(dir, "stat2");
    // 2-vCPU Linux VM after >125 days uptime: idle jiffies exceed 2^31-1 (3.519e9).
    // Default awk OFMT="%.6g" rounded both samples to 3.51947e+09, yielding dt=0 ("unavailable")
    // or false 100% spikes across rounding boundaries.
    writeFileSync(before, "cpu  3505204 14284 3051433 3519465086 2047791 0 273468 0 0 0\n");
    writeFileSync(after, "cpu  3505209 14284 3051438 3519465176 2047791 0 273468 0 0 0\n");
    const cpu = MONITOR_SCRIPT.slice(MONITOR_SCRIPT.indexOf('echo "===CPU==="'), MONITOR_SCRIPT.indexOf('echo "===MEM==="'));
    let read = 0;
    const script = cpu.replace(/\/proc\/stat/g, () => (read++ === 0 ? before : after)).replace("sleep 0.5 2>/dev/null || sleep 1", "true");
    const stdout = execFileSync("bash", ["-c", script], { encoding: "utf8" });
    expect(parseMonitorScriptOutput(stdout).cpu.usagePercent).toBe(10);
  });
});
