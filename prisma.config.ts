import { existsSync } from "node:fs";
import { resolve } from "node:path";

import { config as loadDotenv } from "dotenv";
import { defineConfig, env } from "prisma/config";

// dotenv keeps the first value it sees, so the most specific file comes first:
// the service's own .env.runtime, then .env.local (the installer's file), then
// .env. The old order let .env override .env.local (A10-03).
const envFiles = [".env.runtime", ".env.local", ".env"].map((name) => resolve(process.cwd(), name)).filter((path) => existsSync(path));

if (envFiles.length > 0) {
  loadDotenv({ path: envFiles, quiet: true });
}

const COMPOSE_DATABASE_URL_PLACEHOLDER = "postgresql://vcontrolhub@postgres:5432/vcontrolhub";

function resolveDatasourceUrl(): string {
  const raw = process.env.DATABASE_URL?.trim() ?? "";
  if (
    process.env.VCH_COMPOSE_BUILD_DATABASE_URL === "1" &&
    typeof process.env.POSTGRES_PASSWORD === "string" &&
    process.env.POSTGRES_PASSWORD.length > 0 &&
    (!raw || raw === COMPOSE_DATABASE_URL_PLACEHOLDER)
  ) {
    const user = encodeURIComponent(process.env.POSTGRES_USER || "vcontrolhub");
    const password = encodeURIComponent(process.env.POSTGRES_PASSWORD);
    const host = process.env.POSTGRES_HOST || "postgres";
    const port = process.env.POSTGRES_PORT || "5432";
    const db = encodeURIComponent(process.env.POSTGRES_DB || "vcontrolhub");
    return `postgresql://${user}:${password}@${host}:${port}/${db}`;
  }
  return env("DATABASE_URL");
}

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: {
    seed: "npm run prisma:seed",
  },
  datasource: {
    url: resolveDatasourceUrl(),
    shadowDatabaseUrl: process.env.SHADOW_DATABASE_URL,
  },
});
