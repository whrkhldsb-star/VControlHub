import { usesLocalStorageRoot } from "@/lib/storage/drivers/capabilities";
import { expandStorageBasePath, tenantStorageBasePath } from "@/lib/storage/path-utils";

export function portableCustomerPath(value: string) {
  return expandStorageBasePath(value).replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

/** Record the source's convention while its STORAGE_ROOT is still known. A
 * tenant may use an absolute custom path, even on their default node. */
export function isGeneratedCustomerRoot(node: { driver: string; teamId: string | null; basePath: string }) {
  return usesLocalStorageRoot(node.driver) && !!node.teamId
    && portableCustomerPath(node.basePath) === portableCustomerPath(tenantStorageBasePath(node.teamId));
}
