import { describe, expect, it } from "vitest";
import { encodePowerShellProgram } from "@/lib/command/template-command";
import { t } from "@/lib/i18n/service-translations";
import { NO_SYSTEMD_MARK } from "../systemd";
import { watchCommands } from "../watch-check";
import { parseSystemdWatch, parseWindowsWatch, systemdWatchProgram, windowsWatchScript } from "../watch-program";
import { downServicesSentence, isDown, observeWatch, watchStatus, type WatchMark } from "../watch-state";

const block = (fields: Record<string, string>) => Object.entries(fields).map(([key, value]) => `${key}=${value}`).join("\n");
const unit = (id: string, active: string, sub: string, extra: Record<string, string> = {}) => block({
  Names: id, Result: "success", NRestarts: "0", ExecMainStatus: "0", Id: id, Description: id, LoadState: "loaded",
  ActiveState: active, SubState: sub, UnitFileState: "enabled", ActiveEnterTimestamp: "Tue 2026-12-22 08:15:01 UTC", ...extra,
});

describe("the watch read on Linux", () => {
  it("names only the marked units, each quoted, after the end of the options", () => {
    expect(systemdWatchProgram(["maibot.service", "napcat@1.service"])).toContain(
      "systemctl show --no-pager --property=Names,Id,Description,LoadState,ActiveState,SubState,UnitFileState,ActiveEnterTimestamp,NRestarts,Result,ExecMainStatus -- 'maibot.service' 'napcat@1.service'",
    );
  });

  it("refuses a hostile name before anything runs", () => {
    expect(() => systemdWatchProgram(["maibot.service; reboot"])).toThrow();
    expect(() => systemdWatchProgram(["reboot.target"])).toThrow();
  });

  it("reads one service, several, a removed one and one asked for by an alias", () => {
    expect(parseSystemdWatch(unit("maibot.service", "active", "running"), ["maibot.service"])).toEqual([
      { name: "maibot.service", state: "running", exitCode: null, since: "2026-12-22T08:15:01Z" },
    ]);
    const output = [
      unit("maibot.service", "failed", "failed", { Result: "exit-code", ExecMainStatus: "1" }),
      unit("napcat.service", "activating", "auto-restart", { NRestarts: "6" }),
      block({ Id: "gone.service", Names: "gone.service", LoadState: "not-found", ActiveState: "inactive", SubState: "dead" }),
      unit("ssh.service", "active", "running", { Names: "ssh.service sshd.service" }),
      unit("certbot.service", "active", "exited"),
    ].join("\n\n");
    expect(parseSystemdWatch(output, ["maibot.service", "napcat.service", "gone.service", "sshd.service", "certbot.service"])).toEqual([
      { name: "maibot.service", state: "failed", exitCode: 1, since: null },
      { name: "napcat.service", state: "restarting", exitCode: null, since: null },
      { name: "gone.service", state: "gone", exitCode: null, since: null },
      { name: "sshd.service", state: "running", exitCode: null, since: "2026-12-22T08:15:01Z" },
      { name: "certbot.service", state: "exited", exitCode: null, since: "2026-12-22T08:15:01Z" },
    ]);
  });

  it("concludes nothing from an answer that lacks a unit or comes from a system without systemd", () => {
    expect(parseSystemdWatch(unit("maibot.service", "active", "running"), ["maibot.service", "napcat.service"])).toBeNull();
    expect(parseSystemdWatch(`${NO_SYSTEMD_MARK}\n`, ["maibot.service"])).toBeNull();
  });
});

describe("the watch read on Windows", () => {
  it("queries only the named services, their names as literals the filter is joined from", () => {
    const script = windowsWatchScript(["MSSQL$SQLEXPRESS", "Apache2.4"]);
    expect(script).toContain("$names = @('MSSQL$SQLEXPRESS', 'Apache2.4')");
    expect(script).toContain("Get-CimInstance -ClassName Win32_Service -Filter $filter");
    expect(script).not.toContain("Get-CimInstance -ClassName Win32_Service |");
    expect(encodePowerShellProgram(script)).toMatch(/^powershell/i);
  });

  it("asks for as many names at once as the Agent's command line takes, and for all of them", () => {
    const names = Array.from({ length: 50 }, (_, index) => `Vendor Service ${String(index).padStart(2, "0")} ${"with a very long name ".repeat(4).trim()}`);
    const parts = watchCommands("windows", names);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every(({ command }) => command.length <= 8_100)).toBe(true);
    expect(parts.flatMap(({ asked }) => asked)).toEqual(names);
    expect(watchCommands("windows", ["W3SVC", "NapCat"])).toHaveLength(1);
    expect(watchCommands("systemd", names.map((_, index) => `worker-${index}.service`))).toHaveLength(1);
  });

  it("refuses a name that could leave its literal", () => {
    expect(() => windowsWatchScript(["a' ; Stop-Computer ; '"])).toThrow();
    expect(() => windowsWatchScript(["W3SVC*"])).toThrow();
  });

  it("reads one service, several, and one Windows no longer has", () => {
    const one = JSON.stringify({ Name: "W3SVC", DisplayName: "World Wide Web Publishing Service", State: "Running", StartMode: "Auto", Delayed: false, ExitCode: 0, SpecificExitCode: 0, Since: "2026-12-22T07:00:00.0000000Z" });
    expect(parseWindowsWatch(one, ["W3SVC"])).toEqual([{ name: "W3SVC", state: "running", exitCode: null, since: "2026-12-22T07:00:00.000Z" }]);
    const several = JSON.stringify([
      { Name: "W3SVC", State: "Stopped", StartMode: "Manual", ExitCode: 0, SpecificExitCode: 0, Since: null },
      { Name: "MSSQL$SQLEXPRESS", State: "Stopped", StartMode: "Auto", ExitCode: 1067, SpecificExitCode: 0, Since: null },
    ]);
    expect(parseWindowsWatch(several, ["w3svc", "MSSQL$SQLEXPRESS", "NapCat"])).toEqual([
      { name: "w3svc", state: "stopped", exitCode: null, since: null },
      { name: "MSSQL$SQLEXPRESS", state: "failed", exitCode: 1067, since: null },
      { name: "NapCat", state: "gone", exitCode: null, since: null },
    ]);
    expect(parseWindowsWatch("[]", ["NapCat"])).toEqual([{ name: "NapCat", state: "gone", exitCode: null, since: null }]);
    expect(parseWindowsWatch("not json", ["NapCat"])).toBeNull();
  });
});

const fresh: WatchMark = { name: "maibot.service", state: null, exitCode: null, seenAt: null, downSince: null, downCount: 0, resting: false, restCommandId: null, markedById: "user-1" };
const at = (minute: number) => new Date(Date.UTC(2026, 11, 23, 2, minute));
/** Marked, and seen running once. */
const ran: WatchMark = { ...fresh, state: "running", seenAt: at(0) };

describe("a mark across reads", () => {
  it("is not down after one bad read, and is after two in a row", () => {
    const once = observeWatch(ran, { state: "failed", exitCode: 1 }, at(0), null);
    expect(once).toMatchObject({ state: "failed", exitCode: 1, downCount: 1, downSince: at(0) });
    expect(isDown(once)).toBe(false);
    const twice = observeWatch(once, { state: "failed", exitCode: 1 }, at(3), null);
    expect(twice).toMatchObject({ downCount: 2, downSince: at(0) });
    expect(isDown(twice)).toBe(true);
    const back = observeWatch(twice, { state: "running", exitCode: null }, at(6), null);
    expect(back).toMatchObject({ state: "running", exitCode: null, downCount: 0, downSince: null });
    expect(isDown(back)).toBe(false);
  });

  it("counts a oneshot unit that ran as running, and a stopped, looping or removed one as not", () => {
    expect(observeWatch(fresh, { state: "exited", exitCode: null }, at(0), null).downCount).toBe(0);
    for (const state of ["stopped", "restarting", "gone"] as const) expect(observeWatch(ran, { state, exitCode: null }, at(0), null).downCount).toBe(1);
    for (const state of ["starting", "stopping", "paused"] as const) expect(observeWatch(ran, { state, exitCode: null }, at(0), null).downCount).toBe(0);
  });

  it("takes two reads a moment apart, as of a page opened again during a restart, for one", () => {
    const once = observeWatch(ran, { state: "stopped", exitCode: null }, at(3), null);
    const again = observeWatch(once, { state: "stopped", exitCode: null }, new Date(at(3).getTime() + 20_000), null);
    expect(again).toMatchObject({ downCount: 1, downSince: at(3) });
    expect(isDown(again)).toBe(false);
    expect(isDown(observeWatch(again, { state: "stopped", exitCode: null }, at(4), null))).toBe(true);
  });

  it("rests for a service that did not run when it was marked, until it has run", () => {
    const seen = observeWatch(observeWatch(fresh, { state: "failed", exitCode: 1 }, at(0), null), { state: "failed", exitCode: 1 }, at(3), null);
    expect(seen).toMatchObject({ resting: true, downCount: 0 });
    expect(isDown(seen)).toBe(false);
    const repaired = observeWatch(seen, { state: "running", exitCode: null }, at(6), null);
    expect(repaired.resting).toBe(false);
    expect(isDown(observeWatch(observeWatch(repaired, { state: "failed", exitCode: 1 }, at(9), null), { state: "failed", exitCode: 1 }, at(12), null))).toBe(true);
  });

  it("rests after a stop from the page until it is seen running after that stop", () => {
    const stopped = { ...fresh, state: "running", seenAt: at(0), resting: true, restCommandId: "cmd-stop" };
    // The stop was filed and has not taken effect: the service still runs, the rest holds.
    const open = observeWatch(stopped, { state: "running", exitCode: null }, at(3), "open");
    expect(open).toMatchObject({ resting: true, restCommandId: "cmd-stop", downCount: 0 });
    const down = observeWatch(observeWatch(open, { state: "stopped", exitCode: null }, at(6), "ended"), { state: "stopped", exitCode: null }, at(9), null);
    expect(down).toMatchObject({ resting: true, restCommandId: null, downCount: 0 });
    expect(isDown(down)).toBe(false);
    expect(observeWatch(down, { state: "running", exitCode: null }, at(12), null)).toMatchObject({ resting: false, downCount: 0 });
  });

  it("goes on watching while a stop waits for approval, and rests from the approval on", () => {
    const [running, stopped, failed] = [{ state: "running", exitCode: null }, { state: "stopped", exitCode: null }, { state: "failed", exitCode: 1 }] as const;
    const noted = { ...ran, restCommandId: "cmd-stop" };
    expect(observeWatch(noted, running, at(3), "waiting")).toMatchObject({ resting: false, restCommandId: "cmd-stop" });
    // It dies by itself before anybody has decided: news like any other.
    const died = observeWatch(observeWatch(noted, failed, at(3), "waiting"), failed, at(6), "waiting");
    expect(isDown(died)).toBe(true);
    // Approved while it is down: whoever did meant it to stay down.
    expect(observeWatch(died, failed, at(9), "ended")).toMatchObject({ resting: true, restCommandId: null, downCount: 0 });
    // Approved and carried out between two reads.
    const approved = observeWatch(noted, stopped, at(3), "ended");
    expect(isDown(observeWatch(approved, stopped, at(6), null))).toBe(false);
    expect(observeWatch(noted, running, at(3), "open")).toMatchObject({ resting: true, restCommandId: "cmd-stop" });
    expect(observeWatch(noted, running, at(3), "dropped")).toMatchObject({ resting: false, restCommandId: null });
  });

  it("ends the rest of a stop that was rejected, so a later failure alerts", () => {
    const stopped = { ...fresh, state: "running", seenAt: at(0), resting: true, restCommandId: "cmd-stop" };
    const rejected = observeWatch(stopped, { state: "running", exitCode: null }, at(3), "dropped");
    expect(rejected).toMatchObject({ resting: false, restCommandId: null });
    const failed = observeWatch(observeWatch(rejected, { state: "failed", exitCode: 2 }, at(6), null), { state: "failed", exitCode: 2 }, at(9), null);
    expect(isDown(failed)).toBe(true);
  });
});

describe("what the alert reads from a server's marks", () => {
  const interval = 3 * 60_000;
  const down = (name: string, seenAt: Date): WatchMark => ({ ...fresh, name, state: "failed", exitCode: 1, seenAt, downSince: at(0), downCount: 2 });
  const running = (name: string, seenAt: Date): WatchMark => ({ ...fresh, name, state: "running", seenAt });

  it("counts the marks that are down", () => {
    expect(watchStatus([down("b.service", at(6)), running("a.service", at(6)), down("a2.service", at(6))], at(7), interval)).toMatchObject({
      known: true, down: [{ name: "a2.service" }, { name: "b.service" }], seenAt: at(6),
    });
  });

  it("says nothing while a mark is unknown: never seen, or older than three intervals", () => {
    expect(watchStatus([down("b.service", at(6)), { ...fresh, name: "new.service" }], at(7), interval)).toEqual({ known: false });
    expect(watchStatus([down("b.service", at(0))], at(10), interval)).toEqual({ known: false });
    expect(watchStatus([down("b.service", at(0))], at(9), interval)).toMatchObject({ known: true });
  });

  it("keeps a state from a clock that jumped back, and has none down without marks", () => {
    expect(watchStatus([down("b.service", at(30))], at(7), interval)).toMatchObject({ known: true, down: [{ name: "b.service" }] });
    expect(watchStatus([], at(7), interval)).toEqual({ known: true, down: [], seenAt: null });
  });
});

describe("the alert's sentence", () => {
  const down = [
    { name: "maibot.service", state: "failed" as const, exitCode: 1 },
    { name: "napcat.service", state: "restarting" as const, exitCode: null },
    { name: "old.service", state: "gone" as const, exitCode: null },
    { name: "web.service", state: "stopped" as const, exitCode: null },
  ];

  it("names each service and what is wrong with it, in Chinese", () => {
    expect(downServicesSentence(down, (key, vars) => t(key, "zh", vars))).toBe(
      "maibot.service 启动失败（退出码 1）、napcat.service 反复重启、old.service 已不存在（服务已被删除）、web.service 已停止",
    );
  });

  it("and in English", () => {
    expect(downServicesSentence(down.slice(0, 2), (key, vars) => t(key, "en", vars))).toBe("maibot.service failed (exit code 1), napcat.service keeps restarting");
  });
});
