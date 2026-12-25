/**
 * Self-protection for the hub host's Docker scope.
 *
 * The Docker page lists every container of the daemon VControlHub itself runs
 * on — including the container this very process lives in and the database
 * beside it. Stop, Restart and Remove were one click each: stopping the web
 * container ends the API that would have to start it again, and stopping the
 * database takes every page down with it. Nothing on the page said which
 * containers those were.
 *
 * This module tells them apart and decides what a lifecycle action on them
 * needs:
 *  - `self`   — the container this process runs in. Stop and remove are
 *               refused outright: they cannot be undone from the product.
 *  - `member` — the other containers of the same Compose project (database,
 *               worker, SSH proxy), and a container named like the database
 *               host. Every disruptive action needs an explicit
 *               `confirmSelfTarget`, which the page only sends after the
 *               operator typed the name.
 *
 * Only the hub host is concerned: a customer's VPS runs none of this.
 */
import os from "node:os";

import { BusinessError, ConflictError, NotFoundError } from "@/lib/errors";
import { COMPOSE_PROJECT_LABEL } from "./compose-inventory";
import { t } from "@/lib/i18n/service-translations";

export type ControlPlaneRole = "self" | "member";

export type SelfProtectionContainer = {
  Id?: string;
  Names?: string[];
  Labels?: Record<string, string> | null;
};

export type HubSelfIdentity = {
  /** Hostname of this process: inside a container, Docker sets it to the container id's first 12 characters. */
  hostname: string | null;
  /** Compose project the control plane runs as, when the deployment names it explicitly. */
  composeProject: string | null;
  /** Host part of DATABASE_URL: inside Compose that is the database container's name or service. */
  databaseHost: string | null;
};

function databaseHostFrom(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const host = new URL(url).hostname.toLowerCase();
    // A loopback or socket address names no container.
    return host && host !== "localhost" && host !== "127.0.0.1" && host !== "::1" && host !== "[::1]" ? host : null;
  } catch {
    return null;
  }
}

export function hubSelfIdentity(env: NodeJS.ProcessEnv = process.env): HubSelfIdentity {
  const hostname = (env.HOSTNAME || os.hostname() || "").trim().toLowerCase() || null;
  return {
    hostname,
    composeProject: env.VCONTROLHUB_COMPOSE_PROJECT?.trim() || null,
    databaseHost: databaseHostFrom(env.DATABASE_URL),
  };
}

const names = (container: SelfProtectionContainer) => (container.Names ?? []).map((name) => name.replace(/^\//, "").toLowerCase());

function isSelf(container: SelfProtectionContainer, identity: HubSelfIdentity): boolean {
  const { hostname } = identity;
  if (!hostname) return false;
  const id = (container.Id ?? "").toLowerCase();
  if (/^[a-f0-9]{12,64}$/.test(hostname) && id.startsWith(hostname)) return true;
  return names(container).includes(hostname);
}

/** Which of `containers` belong to VControlHub's own control plane, by container id. */
export function classifyControlPlane(
  containers: SelfProtectionContainer[],
  identity: HubSelfIdentity = hubSelfIdentity(),
): Map<string, ControlPlaneRole> {
  const roles = new Map<string, ControlPlaneRole>();
  const self = containers.find((container) => isSelf(container, identity));
  const project = identity.composeProject ?? self?.Labels?.[COMPOSE_PROJECT_LABEL] ?? null;
  for (const container of containers) {
    if (!container.Id) continue;
    if (container === self) {
      roles.set(container.Id, "self");
    } else if (
      (project && container.Labels?.[COMPOSE_PROJECT_LABEL] === project)
      || (identity.databaseHost && names(container).includes(identity.databaseHost))
    ) {
      roles.set(container.Id, "member");
    }
  }
  return roles;
}

/** Add `VchControlPlane` to the hub host's container list, for the page's badge. */
export function annotateControlPlane<T extends SelfProtectionContainer>(
  containers: T[],
  identity: HubSelfIdentity = hubSelfIdentity(),
): Array<T & { VchControlPlane?: ControlPlaneRole }> {
  const roles = classifyControlPlane(containers, identity);
  return containers.map((container) => {
    const role = container.Id ? roles.get(container.Id) : undefined;
    return role ? { ...container, VchControlPlane: role } : container;
  });
}

export type DisruptiveAction = "stop" | "restart" | "remove" | "down" | "up";

/** Refused action on VControlHub's own containers; `details` tells the page whether a typed confirmation unlocks it. */
export class ControlPlaneTargetError extends ConflictError {
  readonly requiresConfirmation: boolean;

  constructor(message: string, detail: { requiresConfirmation: boolean; containers: string[]; action: DisruptiveAction }) {
    super(message, { selfTarget: true, ...detail });
    this.name = "ControlPlaneTargetError";
    this.requiresConfirmation = detail.requiresConfirmation;
  }
}

const displayName = (container: SelfProtectionContainer) => names(container)[0] || (container.Id ?? "").slice(0, 12);

/**
 * Decide whether `action` may run on `targets`, given everything the daemon
 * lists (the classification needs the whole list to find the project).
 *
 * Throws `ControlPlaneTargetError`:
 *  - always, when the action would stop or remove the container this process
 *    runs in (`stop`, `remove`, and a Compose `down`);
 *  - without `confirmSelfTarget`, for any other disruptive action on a
 *    control-plane container.
 */
export function assertControlPlaneActionAllowed(input: {
  containers: SelfProtectionContainer[];
  targets: SelfProtectionContainer[];
  action: DisruptiveAction;
  confirmSelfTarget?: boolean;
  identity?: HubSelfIdentity;
}): void {
  const roles = classifyControlPlane(input.containers, input.identity ?? hubSelfIdentity());
  const hit = input.targets.filter((container) => container.Id && roles.has(container.Id));
  if (hit.length === 0) return;
  const hitNames = hit.map(displayName);
  const detail = { containers: hitNames, action: input.action };
  const includesSelf = hit.some((container) => roles.get(container.Id!) === "self");
  if (includesSelf && (input.action === "stop" || input.action === "remove" || input.action === "down")) {
    throw new ControlPlaneTargetError(
      t("backend.docker.selfTargetBlocked", { name: hitNames.join(", ") }),
      { ...detail, requiresConfirmation: false },
    );
  }
  if (!input.confirmSelfTarget) {
    throw new ControlPlaneTargetError(
      t("backend.docker.selfTargetConfirmRequired", { name: hitNames.join(", ") }),
      { ...detail, requiresConfirmation: true },
    );
  }
}

/**
 * The container a lifecycle request addresses: by full id, by name, or by an id prefix of at least four
 * characters that only one container has. The Engine API resolves in the same order, but it also takes shorter
 * prefixes: those are not matched here, and the hub host never passes on what this did not match (see
 * resolveHubHostTarget).
 */
export function findAddressedContainer<T extends SelfProtectionContainer>(containers: T[], idOrName: string): T | undefined {
  const wanted = idOrName.replace(/^\//, "").toLowerCase();
  const exact = containers.find((container) => (container.Id ?? "").toLowerCase() === wanted)
    ?? containers.find((container) => names(container).includes(wanted));
  if (exact) return exact;
  if (wanted.length < 4 || !/^[a-f0-9]+$/.test(wanted)) return undefined;
  const byPrefix = containers.filter((container) => (container.Id ?? "").toLowerCase().startsWith(wanted));
  return byPrefix.length === 1 ? byPrefix[0] : undefined;
}

/**
 * The one container a disruptive request on the hub host addresses, from the daemon's own list.
 *
 * A request that names nothing in the list is refused, never passed on: the daemon accepts any unique id prefix,
 * one to three characters included, so `{ id: "a1b", action: "stop" }` matched nothing here, skipped the
 * self-protection and stopped the console's own container all the same. The caller acts on the full id returned
 * here, so the container that was checked is the container the daemon is asked about.
 */
export function resolveHubHostTarget<T extends SelfProtectionContainer>(containers: T[], idOrName: string): T & { Id: string } {
  const addressed = findAddressedContainer(containers, idOrName);
  if (!addressed?.Id) throw new NotFoundError(t("backend.docker.hubTargetNotFound", { id: idOrName.slice(0, 64) }));
  return addressed as T & { Id: string };
}

/** The hub host's container list could not be read: nothing says whether the target is VControlHub itself. */
export class HubTargetUnverifiedError extends BusinessError {
  constructor() {
    super(t("backend.docker.hubTargetUnverified"), undefined, 503);
    this.name = "HubTargetUnverifiedError";
  }
}
