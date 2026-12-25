import { ConflictError } from "@/lib/errors";
import { encodeStructuredMessage } from "@/lib/i18n/structured-message";
import { dockerExec, isDockerNoSuchContainerError, type QuickServiceTarget } from "./docker-cli";

export const INSTANCE_LABEL = "com.vcontrolhub.quick-service.instance";
export const INSTALL_LABEL = "com.vcontrolhub.quick-service.install";

/** A container that is not the one the hub made for this service is never touched. */
export const notThisService = () => new ConflictError(encodeStructuredMessage({ code: "backend.quickService.targetMismatch" }));

type OwnershipCheck = { storedId?: string | null; installId?: string; reconcile?: boolean };

export async function ownedContainer(target: QuickServiceTarget, name: string, serviceId: string, check: OwnershipCheck) {
  const format = ['{{.Id}}', '{{index .Config.Labels "com.vcontrolhub.quick-service"}}',
    `{{index .Config.Labels "${INSTANCE_LABEL}"}}`, `{{index .Config.Labels "${INSTALL_LABEL}"}}`].join("|");
  let raw: string;
  try {
    raw = await dockerExec(target, ["inspect", "--type=container", "--format=" + format, name], 10_000);
  } catch (error) {
    if (isDockerNoSuchContainerError(error)) return null;
    throw error;
  }
  const [id, managed, instance, install] = raw.trim().split("|");
  // compat(remove by 2027-06-30): containers created before 2026-11-22 carry no instance label. Until the service is
  // reinstalled, such a container is accepted only by the container id the hub stored for this service.
  const legacy = (!instance || instance === "<no value>") && check.storedId === id;
  const unexpectedId = check.storedId && check.storedId !== id && !check.reconcile;
  if (!id || !/^[a-f0-9]{64}$/.test(id) || managed !== "true" || (instance !== serviceId && !legacy) ||
    unexpectedId || (check.installId && install !== check.installId)) {
    throw notThisService();
  }
  return id;
}
