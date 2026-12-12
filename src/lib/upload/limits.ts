import { getRuntimeSettingNumberCached } from "@/lib/settings/runtime-cache";

export {
	UPLOAD_DISK_RESERVE_BYTES,
	freeBytesOn,
	readStorageUploadMaxBytes,
	requiredUploadHeadroom,
} from "@/lib/storage/upload-limits";

/**
 * Largest chunked storage upload: the `storage.uploadMaxBytes` setting, else
 * STORAGE_UPLOAD_MAX_BYTES, else 2 GiB. Sync callers (schema parsing) get the
 * per-process cached value, refreshed within a minute of a change.
 */
export function getStorageUploadMaxBytes(): number {
	return getRuntimeSettingNumberCached("storage.uploadMaxBytes");
}
