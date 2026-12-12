import { ValidationError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { createAgentFileClient } from "../agent-file-client";
import { storageDriverCapabilities } from "./capabilities";
import { remoteOperations } from "./remote";
import type { StorageDriver, StorageNodeWithCredentials } from "./types";

export function createAgentDriver(node: StorageNodeWithCredentials): StorageDriver {
  const { id, expectedRoot } = node;
  if (!id) throw new ValidationError(t("backend.fileAgent.unavailable"));
  const client = createAgentFileClient(id, undefined, expectedRoot);
  const move = (source: string, destination: string) => client.rename(source, destination, false, true);

  return {
    capabilities: storageDriverCapabilities.AGENT,
    healthTransport: "Agent",
    ...remoteOperations(client),
    async publish(relativePath, sourcePath, upload) {
      upload?.guard?.assertHeld();
      const version = await client.writeLocal(
        relativePath, sourcePath, upload?.checksum, upload?.beforePublish,
        upload?.expectedVersion, upload?.onPublished, upload?.guard?.assertHeld,
      );
      upload?.onVersion?.(version);
      return relativePath;
    },
    async delete(relativePath, options) {
      const target = options.expectedRoot === undefined || options.expectedRoot === expectedRoot
        ? client : createAgentFileClient(id, undefined, options.expectedRoot);
      await target.delete(relativePath, options.isDirectory, options.version, options.emptyOnly);
    },
    rename(source, destination, noReplace) {
      return noReplace ? move(source, destination) : client.rename(source, destination);
    },
    move,
    renameIdentity: client.renameIdentity,
  };
}
