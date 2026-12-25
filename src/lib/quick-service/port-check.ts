import { AppError, ValidationError } from "@/lib/errors";
import { getErrorMessage } from "@/lib/http/error-message";
import { apiCopy } from "@/lib/i18n/api-copy";
import { getRemoteUsedPorts, isRemotePortAvailable } from "./docker-cli";
import { persistedPortOwners } from "./port-inventory";
import { allocatePort, checkPort, getUsedPorts, releasePortReservation } from "./service";
import { type quickServiceRemoteTarget } from "./target-identity";
import { HUB_HOST_INSTANCE_KEY } from "@/lib/job/quick-service-target";

type PortQuery = {
  action: "check" | "allocate" | "used-ports";
  port?: number;
  preferred?: number;
  serverId?: string;
};

export async function checkQuickServicePort(
  { action, port, preferred, serverId }: PortQuery,
  remote?: ReturnType<typeof quickServiceRemoteTarget>,
) {
  const persistedPortOwner = await persistedPortOwners(serverId ?? HUB_HOST_INSTANCE_KEY);

  // action=allocate: suggest a free port
  if (action === "allocate") {
    try {
      if (remote) {
        const start = preferred ?? 10_000;
        const usedPorts = new Set([...(await getRemoteUsedPorts(remote)), ...persistedPortOwner.keys()]);
        for (let offset = 0; offset < 2_000; offset += 1) {
          const candidate = ((start - 1 + offset) % 65_535) + 1;
          if (!usedPorts.has(candidate)) {
            return { port: candidate, available: true };
          }
        }
        throw new Error("No available remote port found");
      }
      // Suggest only: the install runs in the worker process, so a
      // reservation held here protected nothing and only shrank the pool.
      const owner = Symbol("port suggestion");
      let allocated = await allocatePort(preferred && !persistedPortOwner.has(preferred) ? preferred : undefined, owner);
      while (persistedPortOwner.has(allocated)) {
        releasePortReservation(allocated, owner);
        allocated = await allocatePort(undefined, owner);
      }
      releasePortReservation(allocated, owner);
      return { port: allocated, available: true };
    } catch (err) {
      const msg = getErrorMessage(err, "Configuration check failed");
      throw new AppError({ code: "INTERNAL_ERROR", message: msg, status: 500 });
    }
  }

  // action=used-ports: list all currently used ports
  if (action === "used-ports") {
    const liveUsed = remote ? await getRemoteUsedPorts(remote) : await getUsedPorts();
    return { usedPorts: [...new Set([...liveUsed, ...persistedPortOwner.keys()])].sort((a, b) => a - b) };
  }

  // Default: check a specific port
  if (port === undefined) {
    throw new ValidationError(apiCopy("apiCopy.please.provide.the.port.parameter.b3868220"));
  }
  if (persistedPortOwner.has(port)) {
    return { port, available: false, usedBy: persistedPortOwner.get(port) ?? null };
  }

  const result = remote
    ? {
        available: await isRemotePortAvailable(remote, port),
        usedBy: null as string | null,
      }
    : await checkPort(port);
  return { port, ...result };
}
