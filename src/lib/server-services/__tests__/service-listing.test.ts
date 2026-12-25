import { describe, expect, it } from "vitest";
import { isPlatformOwnService, markPlatformHost, sortServices } from "../availability";
import { NO_SYSTEMD_MARK, parseSystemdServices } from "../systemd";
import type { ManagedService } from "../types";
import { parseWindowsServices } from "../windows";
import { DEBIAN_12, ROCKY_9, UBUNTU_2204, UBUNTU_2404, WINDOWS_CHINESE, WINDOWS_ONE, WINDOWS_SERVER_2025 } from "./listing-fixtures";

function systemd(output: string): Map<string, ManagedService> {
  const listing = parseSystemdServices(output);
  if (!listing.supported) throw new Error("expected systemd");
  return new Map(listing.services.map((service) => [service.name, service]));
}

describe("the systemd list", () => {
  it("reads Ubuntu 22.04: states, how each starts, since when, what can be done", () => {
    const units = systemd(UBUNTU_2204);
    expect(units.get("nginx.service")).toMatchObject({
      description: "A high performance web server and a reverse proxy server", state: "running", startup: "boot",
      since: "2026-12-21T06:12:44Z", attention: null, actions: ["restart", "stop", "disable"],
    });
    expect(units.get("php8.1-fpm.service")).toMatchObject({ state: "failed", attention: "failed", exitCode: 78, result: "exit-code", since: null, actions: ["restart", "disable"] });
    expect(units.get("app-worker.service")).toMatchObject({ state: "restarting", attention: "restart_loop" });
  });

  it("keeps an escaped template instance as systemd names it, and lists a disabled service that is not loaded", () => {
    const units = systemd(UBUNTU_2204);
    expect(units.get("systemd-fsck@dev-disk-by\\x2duuid-5b8e3c2a\\x2d1f4d.service")).toMatchObject({ state: "exited", startup: "manual", actions: ["restart", "stop"] });
    expect(units.get("getty@tty1.service")).toMatchObject({ state: "running", startup: "boot" });
    expect(units.has("getty@.service")).toBe(false);
    expect(units.get("rsync.service")).toMatchObject({ state: "stopped", startup: "manual", description: "", actions: ["start", "enable"] });
  });

  it("shows a masked unit as disabled with nothing to press, and leaves out a unit whose file does not exist", () => {
    const units = systemd(UBUNTU_2204);
    expect(units.get("systemd-timesyncd.service")).toMatchObject({ startup: "disabled", description: "", actions: [] });
    expect(units.has("plymouth-start.service")).toBe(false);
  });

  it("lists the Agent but offers no change to it", () => {
    expect(systemd(UBUNTU_2204).get("vch-agent.service")).toMatchObject({ platformOwn: true, actions: [] });
  });

  it("reads Debian 12, Rocky 9 and Ubuntu 24.04 the same way", () => {
    expect(systemd(DEBIAN_12).get("cron.service")).toMatchObject({ state: "stopped", startup: "manual", since: null, actions: ["start", "enable"] });
    expect(systemd(ROCKY_9).get("firewalld.service")).toMatchObject({ state: "failed", result: "timeout", exitCode: null });
    expect(systemd(ROCKY_9).get("sshd.service")).toMatchObject({ state: "running", actions: ["restart", "stop", "disable"] });
    expect(systemd(UBUNTU_2404).get("ssh.service")).toMatchObject({ state: "running", startup: "manual", actions: ["restart", "stop", "enable"] });
    expect(systemd(UBUNTU_2404).has("ssh.socket")).toBe(false);
    // Another name of ssh.service, not a second service that has stopped.
    expect(systemd(UBUNTU_2404).has("sshd.service")).toBe(false);
  });

  it("says when systemd is not the system's service manager", () => {
    expect(parseSystemdServices(`${NO_SYSTEMD_MARK}\n`)).toEqual({ supported: false });
  });
});

describe("the Windows list", () => {
  const real = new Map((parseWindowsServices(WINDOWS_SERVER_2025) ?? []).map((service) => [service.name, service]));

  it("reads the program's real output", () => {
    expect(real.size).toBe(8);
    expect(real.get("ArcProxy")).toMatchObject({ state: "running", startup: "boot", delayed: true, since: "2026-12-04T13:40:53.040Z", actions: ["restart", "stop", "disable"] });
    expect(real.get("AppVClient")).toMatchObject({ state: "stopped", startup: "disabled", actions: ["enable"] });
    expect(real.get("LSM")).toMatchObject({ startup: "other", actions: ["restart", "stop"] });
  });

  it("does not call an automatic service that stopped cleanly a fault (started on a trigger)", () => {
    expect(real.get("RemoteRegistry")).toMatchObject({ state: "stopped", attention: null, actions: ["start", "disable"] });
    expect(real.get("ALG")).toMatchObject({ state: "stopped", attention: null });
  });

  it("puts an automatic service that ended with an error first, and reads Chinese display names", () => {
    const services = sortServices(parseWindowsServices(WINDOWS_CHINESE) ?? []);
    expect(services[0]).toMatchObject({ name: "MSSQL$SQLEXPRESS", state: "failed", attention: "exit_code", exitCode: 1067, actions: ["restart", "disable"] });
    expect(services.find((service) => service.name === "Spooler")?.description).toBe("打印后台处理程序");
    expect(services.find((service) => service.name === "LegacyAgent")).toMatchObject({ state: "stopped", attention: null, exitCode: null });
    expect(services.find((service) => service.name === "VControlHubAgent")).toMatchObject({ platformOwn: true, actions: [] });
  });

  it("reads a single object as one service, and refuses output that is no list", () => {
    expect(parseWindowsServices(WINDOWS_ONE)).toEqual([expect.objectContaining({ name: "W3SVC", state: "running" })]);
    expect(parseWindowsServices("Get-CimInstance : Access denied")).toBeNull();
  });
});

describe("the host the platform itself runs on", () => {
  const unit = (name: string, state: ManagedService["state"] = "running"): ManagedService => ({
    name, description: "", state, startup: "boot", delayed: false, since: null, attention: null, exitCode: null, result: null, platformOwn: false, actions: ["restart", "stop", "disable"],
  });
  const marked = (...services: ManagedService[]) => new Map(markPlatformHost(services).map((service) => [service.name, service]));
  const platform = (prefix: string) => [unit(`${prefix}-next.service`), unit(`${prefix}-worker.service`), unit(`${prefix}-ssh-ws.service`)];

  it("is told by its units, whatever prefix they were installed with; they are left alone and what they need is marked", () => {
    for (const prefix of ["vcontrolhub", "console"]) {
      const list = marked(...platform(prefix), unit("postgresql@16-main.service"), unit("caddy.service"), unit("nginx.service", "stopped"), unit("cron.service"));
      expect(list.get(`${prefix}-worker.service`)).toMatchObject({ platformOwn: true, actions: [] });
      expect(list.get("postgresql@16-main.service")).toMatchObject({ platformNeeds: true, actions: ["restart", "stop", "disable"] });
      expect(list.get("caddy.service")?.platformNeeds).toBe(true);
      // A web server that does not run serves nobody.
      expect(list.get("nginx.service")?.platformNeeds).toBeUndefined();
      expect(list.get("cron.service")?.platformNeeds).toBeUndefined();
    }
  });

  it("is not any other host with a database, or with a program called next", () => {
    const list = marked(unit("shop-next.service"), unit("postgresql.service"), unit("nginx.service"));
    expect([...list.values()].every((service) => !service.platformOwn && !service.platformNeeds)).toBe(true);
  });
});

it("knows the platform's own services by the names it installs, and leaves a script somebody named after it alone", () => {
  for (const name of ["vch-agent.service", "vch-agent-update.service", "vch-files.service", "vcontrolhub-agent.service", "vcontrolhub-direct.service", "vcontrolhub-ssh-ws.service", "VControlHubAgent", "VControlHubAgentLifecycle"]) {
    expect(isPlatformOwnService(name), name).toBe(true);
  }
  for (const name of ["vcontrolhub-product-review-20261015.service", "vcontrolhub-sync.service", "vch-tools.service", "my-vch-agent.service"]) {
    expect(isPlatformOwnService(name), name).toBe(false);
  }
});
