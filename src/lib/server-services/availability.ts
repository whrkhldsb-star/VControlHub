/** What the page offers for a service, and the order of the list. Pure and browser-safe. */
import type { ManagedService, ServiceAction, ServiceState } from "./types";

/**
 * This platform's own services on a server, by the names it installs them under: its Agent (`vch-agent`,
 * `VControlHubAgent`), the file helper and the direct gateway, and its own units on the host it runs on. The
 * page's commands travel through them. On Windows the Agent ends the command's process tree when it stops, so a
 * restart sent through it stops the Agent and never starts it again; on Linux systemd completes the restart but the
 * command's result is lost with the old process. They are changed from the server's Agent settings, not here.
 */
const PLATFORM_OWN = /^(?:vcontrolhub(?:-(?:agent|direct(?:-(?:caddy|gateway))?|next|worker|ssh-ws|aria2|backup))?|vch-(?:agent|files)(?:-(?:update|recover))?|VControlHub(?:Agent|Direct)[a-z]*)$/i;

export function isPlatformOwnService(name: string): boolean {
	return PLATFORM_OWN.test(name.replace(/\.service$/, "").replace(/@.*$/, ""));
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

/** What a platform installed from deploy/systemd stands on when it runs on the same host. */
const PLATFORM_NEEDS = /^(?:postgres(?:ql)?(?:[@-][\w.@-]+)?|caddy|nginx|apache2|httpd|haproxy|traefik|redis(?:-server)?|valkey(?:-server)?)\.service$/;

/**
 * The host the platform itself runs on is told by its units, which share a prefix an installation may choose
 * (`<prefix>-next`, `-worker`, `-ssh-ws`). They are not changed from the page, and what they need is marked: with its
 * database or its web server stopped, this page cannot be opened to start it again.
 */
export function markPlatformHost(services: ManagedService[]): ManagedService[] {
	const names = new Set(services.map(({ name }) => name));
	const prefix = services.map(({ name }) => /^([\w.-]+)-next\.service$/.exec(name)?.[1])
		.find((found) => found && names.has(`${found}-worker.service`) && names.has(`${found}-ssh-ws.service`));
	if (!prefix) return services;
	return services.map((service) => (service.name.startsWith(`${prefix}-`) ? { ...service, platformOwn: true, actions: [] }
		: RUNNING.has(service.state) && PLATFORM_NEEDS.test(service.name) ? { ...service, platformNeeds: true } : service));
}

/** What needs attention first, then by name. */
export function sortServices(services: ManagedService[]): ManagedService[] {
	return [...services].sort((a, b) => Number(Boolean(b.attention)) - Number(Boolean(a.attention))
		|| a.name.localeCompare(b.name, "en", { sensitivity: "base" }));
}
