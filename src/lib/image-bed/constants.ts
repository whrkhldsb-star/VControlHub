import * as path from "node:path";

import { config } from "@/lib/config/env";

function resolveUploadDir() {
  if (config.storage.imageUploadDir) return config.storage.imageUploadDir;
  const appDir = config.app.appDir?.trim() || process.cwd();
  return path.join(appDir, "uploads", "image-bed");
}

/** Directory where uploaded image files are stored on disk. */
export const UPLOAD_DIR = resolveUploadDir();
