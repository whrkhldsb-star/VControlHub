/** Safe lifetime used by the file-manager's one-click public sharing flow. */
export const QUICK_SHARE_DEFAULT_EXPIRY_HOURS = 24;

/** How many files one request may share, one link each (the drive's selection bar). */
export const SHARE_BATCH_MAX = 50;

/** What a clean-up of share records removes: revoked and expired links, or one of the two (S3-5). */
export const INACTIVE_SHARE_SCOPES = ["inactive", "revoked", "expired"] as const;
export type InactiveShareScope = (typeof INACTIVE_SHARE_SCOPES)[number];
