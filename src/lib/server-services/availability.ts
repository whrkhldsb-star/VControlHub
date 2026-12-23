/** What the page offers for a service, and the order of the list. Pure and browser-safe. */
import type { ManagedService, ServiceAction, ServiceState } from "./types";

/**
 * This platform's own services on a server: its Agent (`vch-agent`, `VControlHubAgent`) and the file helper. The
 * page's commands travel through them. On Windows the Agent ends the command's process tree when it stops, so a
 * restart sent through it stops the Agent and never starts it again; on Linux systemd completes the restart but the
 * command's result is lost with the old process. They are changed from the server's Agent settings, not here.
 */
const PLATFORM_OWN = /^(?:vcontrolhub|vch-(?:agent|files))[\w@.:-]*$/i;

export function isPlatformOwnService(name: string): boolean {
	return PLATFORM_OWN.test(name.replace(/\.service$/, ""));
}

const RUNNING: ReadonlySet<ServiceState> = new Set(["running", "exited", "restarting", "starting", "stopping", "paused"]);

/** The primary action first ("restart" on a running or failed service, "start" on a stopped one), then the rest. */
export function actionsFor(input: {
	state: ServiceState;
	platformOwn: boolean;
	/** False for a service the system refuses to start (masked, or disabled on Windows). */
	startable: boolean;
	/** Whether it can be set to start with the system, or no longer to. */
	toggle: "enable" | "disable" | null;
}): ServiceAction[] {
	if (input.platformOwn) return [];
	const actions: ServiceAction[] = [];
	if (RUNNING.has(input.state)) actions.push("restart", "stop");
	else if (input.startable) actions.push(input.state === "failed" ? "restart" : "start");
	if (input.toggle) actions.push(input.toggle);
	return actions;
}

/** What needs attention first, then by name. */
export function sortServices(services: ManagedService[]): ManagedService[] {
	return [...services].sort((a, b) => Number(Boolean(b.attention)) - Number(Boolean(a.attention))
		|| a.name.localeCompare(b.name, "en", { sensitivity: "base" }));
}
