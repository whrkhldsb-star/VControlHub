/**
 * The one builder of a service command, for every action and both systems: the services page files what it returns,
 * the assistant's `restart_service` runs it. A name arrives from a browser or a model, so it is validated here and
 * quoted for the shell it goes through; a name that cannot be passed safely is refused with a sentence.
 */
import { ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import { windowsPowerShellCommand } from "@/lib/command/template-command";
import { shellQuote } from "@/lib/shell-quote";
import { deserializeDialect, isServiceUnitName, serviceCommand, sudoFor } from "@/lib/ssh/os-dialect";
import { isPlatformOwnService } from "./availability";
import type { ServiceAction, ServiceSystem } from "./types";
import { isWindowsServiceName, windowsServiceLine } from "./windows";
import { systemdLogProgram } from "./systemd";

export type ServiceHost = { operatingSystem: string; osDialect: string | null; username: string };

/** Which service manager the page can work with on this server; null for one it does not know (OpenRC, SysV init). */
export function serviceSystemOf(server: ServiceHost): ServiceSystem | null {
  if (server.operatingSystem === "WINDOWS") return "windows";
  return deserializeDialect(server.osDialect).serviceManager === "systemd" ? "systemd" : null;
}

/** A unit of another type would let `start` reach targets such as `reboot.target`: only services are named. */
export function checkedServiceName(system: ServiceSystem, name: string): string {
  const valid = system === "windows" ? isWindowsServiceName(name) : isServiceUnitName(name) && name.endsWith(".service");
  if (!valid) throw new ValidationError(apiCopy("apiCopy.services.name.refused", { v0: name.slice(0, 80) }));
  return name;
}

const TITLES: Record<ServiceAction, string> = {
  restart: "Restart service", start: "Start service", stop: "Stop service",
  enable: "Start service with the system", disable: "Do not start service with the system",
};

/**
 * The command for one action and the title of its request. On Windows it is a PowerShell line sent encoded
 * (`windowsPowerShellCommand`): reviewers, the task center and the classifier read the line itself.
 */
export function buildServiceCommand(server: ServiceHost, action: ServiceAction, name: string): { command: string; title: string } {
  const system = serviceSystemOf(server);
  if (!system) throw new ValidationError(apiCopy("apiCopy.services.system.unsupported"));
  const service = checkedServiceName(system, name);
  if (isPlatformOwnService(service)) throw new ValidationError(apiCopy("apiCopy.services.platform.own"));
  const command = system === "windows"
    ? windowsPowerShellCommand(windowsServiceLine(action, service))
    : serviceCommand("systemd", action, service, sudoFor(server));
  return { command, title: `${TITLES[action]}: ${service}` };
}

const UNIT_TYPE = /\.(?:service|socket|target|timer|path|slice|scope|mount|automount|swap|device)$/;

/**
 * Makes a service read its configuration again: a reload, or a restart where it has none. `nginx` is `nginx.service`; a
 * unit of another type is refused as above, because the restart would be the machine's for `reboot.target`.
 */
export function reloadServiceCommand(server: ServiceHost, name: string): string {
  const { serviceManager } = deserializeDialect(server.osDialect);
  if (serviceManager !== "systemd") return serviceCommand(serviceManager, "restart", name, sudoFor(server));
  return serviceCommand("systemd", "reload", checkedServiceName("systemd", UNIT_TYPE.test(name) ? name : `${name}.service`), sudoFor(server));
}

/** The read program of a service's log on Linux; on Windows the caller runs `windowsLogScript`. */
export function systemdLogCommand(server: ServiceHost, name: string): string {
  return systemdLogProgram(shellQuote(checkedServiceName("systemd", name)), sudoFor(server));
}

export function checkedWindowsServiceName(name: string): string {
  return checkedServiceName("windows", name);
}
