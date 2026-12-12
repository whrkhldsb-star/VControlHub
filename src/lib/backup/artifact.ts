import { randomUUID } from "node:crypto";
import type { BackupType } from "./service-types";

/** Both producers reject tiny gzip headers and empty archives before publication. */
export function hasBackupContent(size: number) {
  return Number.isFinite(size) && size >= 32;
}

/** Stored paths use slash-separated components. Each producer also checks its own root. */
export function isPortableArtifactPath(value: string) {
  return !value.includes("\0") && !value.includes("\\")
    && value.split("/").every(part => part !== "" && part !== "." && part !== "..");
}

export function backupArtifactId(now = new Date()) {
  return `${now.toISOString().replace(/[:.]/g, "-")}-${randomUUID()}`;
}

export function platformArtifactExtension(type: BackupType) {
  return type === "DATABASE" ? "sql.gz" : "tar.gz";
}
