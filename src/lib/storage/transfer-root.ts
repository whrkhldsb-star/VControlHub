import { getStorageDriverCapabilities, type StorageFileNode } from "./drivers";
import { localRootIdentity } from "./local-identity";
import { publicWebdavConfig } from "./node-config";
import { resolveStorageRemotePath } from "./remote-containment";

/** Bind a move to the storage namespace across attempts. The caller persists only a digest. */
export async function transferRootIdentity(node: StorageFileNode) {
  const root = [node.id, node.teamId, node.driver, node.basePath, node.serverId];
  switch (getStorageDriverCapabilities(node.driver).rootIdentity) {
    case "device-inode": {
      const identity = await localRootIdentity(node.basePath);
      return identity === "local:absent" ? null : [...root, identity];
    }
    case "canonical-path": {
      const { credentials, remotePath } = await resolveStorageRemotePath(node, "", { allowRoot: true });
      return [...root, remotePath, credentials.host, credentials.port, credentials.username, credentials.hostKeySha256];
    }
    case "paired-root":
      return [...root, node.agentFileShare?.rootIdentity];
    case "endpoint-config": {
      const config = publicWebdavConfig(node.webdavConfigEncrypted);
      // A bearer token may select another account at the same URL.
      return config?.authType === "basic" ? [...root, config.url, config.username] : [...root, node.webdavConfigEncrypted];
    }
  }
}
