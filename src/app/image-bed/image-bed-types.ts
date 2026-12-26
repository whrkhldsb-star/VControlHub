/**
 * Shared types for the image-bed page.
 */

export type ImageItem = {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  width?: number | null;
  height?: number | null;
  album: string | null;
  isPublic: boolean;
  createdAt: string;
  publicUrl: string;
  storageNodeId?: string | null;
  relativePath?: string | null;
  storageNode?: { id: string; name: string; driver: string; server?: { name: string } | null } | null;
  user?: { username: string; displayName: string | null };
};

export type ImageStats = {
  totalCount: number;
  totalSizeBytes: number;
  totalSizeMB: number;
  albums: Array<{ album: string; count: number; sizeBytes: number }>;
  uploadTrend: Array<{ date: string; count: number }>;
};

export type PendingDelete =
  | { type: "single"; id: string; filename: string }
  | { type: "batch"; ids: ReadonlySet<string> };

export { getErrorMessage } from "@/lib/http/error-message";
