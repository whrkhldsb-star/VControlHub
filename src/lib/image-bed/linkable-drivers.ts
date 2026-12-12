import { storageDriverNames, supportsLinkedStorageCopy } from "@/lib/storage/drivers/capabilities";

/**
 * Storage drivers an image-bed image can keep its linked storage copy on. The
 * upload routes (single-shot and chunked) and publish-from-storage accept only
 * these, and removeOwnedLinkedCopies cleans up only these. Client-safe: the
 * node pickers offer only these drivers, so a WebDAV or File Agent node is not
 * offered (and pre-selected) for an upload that is then always refused.
 */
export const IMAGE_LINKABLE_STORAGE_DRIVERS = storageDriverNames.filter(supportsLinkedStorageCopy);

export { supportsLinkedStorageCopy as isImageLinkableStorageDriver };
