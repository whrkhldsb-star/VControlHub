/**
 * The services of a Linux server under systemd: the program that lists them and the parser of its output. Pure;
 * the reader runs the program over the direct channel.
 */
import type { ManagedService, ServiceAttention, ServiceStartup, ServiceState } from "./types";
import { actionsFor, isPlatformOwnService } from "./availability";

export const NO_SYSTEMD_MARK = "@@vch-no-systemd@@";
const UNIT_FILES_MARK = "@@vch-unit-files@@";

export const SYSTEMD_PROPERTIES = "Id,Description,LoadState,ActiveState,SubState,UnitFileState,ActiveEnterTimestamp,NRestarts,Result,ExecMainStatus";

/**
 * Every loaded service with what the page shows, then the unit files (a disabled service that never ran is not
 * loaded). `/run/systemd/system` exists exactly when systemd is the running init; times are printed in UTC so
 * that a zone abbreviation never has to be guessed.
 */
export const SYSTEMD_LIST_PROGRAM = [
  `if [ ! -d /run/systemd/system ]; then echo '${NO_SYSTEMD_MARK}'; exit 0; fi`,
  `LC_ALL=C TZ=UTC systemctl show --no-pager --property=${SYSTEMD_PROPERTIES} '*.service'`,
  `echo '${UNIT_FILES_MARK}'`,
  "LC_ALL=C systemctl list-unit-files --type=service --no-legend --no-pager",
].join("; ");

/** `journalctl` reads the system journal as root or with the journal group; the unit name is validated by the caller. */
export function systemdLogProgram(quotedUnit: string, sudoPattern: string): string {
  return `${sudoPattern ? `${sudoPattern} ` : ""}journalctl -u ${quotedUnit} -n 200 --no-pager -o short-iso 2>&1`;
}

export type SystemdUnit = Record<string, string>;

export function parseSystemdBlocks(text: string): SystemdUnit[] {
  const units: SystemdUnit[] = [];
  let current: SystemdUnit = {};
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) {
      if (current.Id) units.push(current);
      current = {};
      continue;
    }
    const equals = line.indexOf("=");
    if (equals > 0) current[line.slice(0, equals)] = line.slice(equals + 1);
  }
  if (current.Id) units.push(current);
  return units;
}

function parseUnitFiles(text: string): Map<string, string> {
  const files = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^(\S+\.service)\s+(\S+)/.exec(line.trim());
    if (match) files.set(match[1]!, match[2]!);
  }
  return files;
}

function stateOf(unit: SystemdUnit): { state: ServiceState; attention: ServiceAttention | null } {
  const active = unit.ActiveState ?? "";
  const sub = unit.SubState ?? "";
  const restarts = Number.parseInt(unit.NRestarts ?? "0", 10) || 0;
  if (active === "failed") return { state: "failed", attention: "failed" };
  // Between two attempts systemd waits in `auto-restart`; a unit that keeps failing to come up is in that loop.
  if (sub === "auto-restart" || (active === "activating" && restarts > 0)) return { state: "restarting", attention: "restart_loop" };
  if (active === "active" || active === "reloading") return { state: sub === "exited" ? "exited" : "running", attention: null };
  if (active === "activating") return { state: "starting", attention: null };
  if (active === "deactivating") return { state: "stopping", attention: null };
  return { state: "stopped", attention: null };
}

/** `enabled`: with the system; `masked`: refused even by hand; everything else starts by hand or through another unit. */
function startupOf(fileState: string): ServiceStartup {
  if (fileState === "enabled" || fileState === "enabled-runtime") return "boot";
  if (fileState === "masked" || fileState === "masked-runtime") return "disabled";
  if (["disabled", "static", "indirect", "generated", "transient", "linked", "linked-runtime", "alias"].includes(fileState)) return "manual";
  return "other";
}

/** `Tue 2026-12-22 08:15:01 UTC`, as `TZ=UTC` prints it; empty or `n/a` when the unit never ran. */
function utcTimestamp(value: string | undefined): string | null {
  const match = /(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) UTC/.exec(value ?? "");
  return match ? `${match[1]}T${match[2]}Z` : null;
}

export function systemdServiceOf(unit: SystemdUnit, fileState: string): ManagedService {
  const { state, attention } = stateOf(unit);
  const startup = startupOf(fileState);
  const platformOwn = isPlatformOwnService(unit.Id!);
  const status = Number.parseInt(unit.ExecMainStatus ?? "", 10);
  const result = unit.Result && unit.Result !== "success" ? unit.Result : null;
  return {
    name: unit.Id!,
    description: unit.Description && unit.Description !== unit.Id ? unit.Description : "",
    state,
    startup,
    delayed: false,
    since: state === "running" || state === "exited" ? utcTimestamp(unit.ActiveEnterTimestamp) : null,
    attention,
    exitCode: state === "failed" && Number.isFinite(status) && status !== 0 ? status : null,
    result: state === "failed" ? result : null,
    platformOwn,
    actions: actionsFor({
      state, platformOwn,
      startable: startup !== "disabled",
      toggle: fileState === "enabled" ? "disable" : fileState === "disabled" ? "enable" : null,
    }),
  };
}

export type SystemdListing = { supported: false } | { supported: true; services: ManagedService[] };

export function parseSystemdServices(output: string): SystemdListing {
  if (output.includes(NO_SYSTEMD_MARK)) return { supported: false };
  const split = output.indexOf(UNIT_FILES_MARK);
  const shown = split >= 0 ? output.slice(0, split) : output;
  const files = parseUnitFiles(split >= 0 ? output.slice(split + UNIT_FILES_MARK.length) : "");
  const services = new Map<string, ManagedService>();
  for (const unit of parseSystemdBlocks(shown)) {
    if (!unit.Id!.endsWith(".service")) continue;
    // A unit something refers to that has no file: nothing to manage, unless it failed before its file went away.
    if (unit.LoadState === "not-found" && unit.ActiveState !== "failed") continue;
    services.set(unit.Id!, systemdServiceOf(unit, unit.UnitFileState || files.get(unit.Id!) || ""));
  }
  for (const [name, fileState] of files) {
    // A template (`getty@.service`) runs only as an instance; its instances are listed when loaded. An alias
    // (`sshd.service` on Ubuntu) is another name of a service that is listed under its own.
    if (services.has(name) || name.endsWith("@.service") || fileState === "alias") continue;
    services.set(name, systemdServiceOf({ Id: name, LoadState: "not-loaded", ActiveState: "inactive", SubState: "dead" }, fileState));
  }
  return { supported: true, services: [...services.values()] };
}
