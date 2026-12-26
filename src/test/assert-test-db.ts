import { Client } from "pg";
import { resolveDatabaseConnectionString } from "../lib/config/connection-string";

/**
 * PostgreSQL integration suites create, rewrite and delete rows across the whole schema. Refuse to run them
 * against anything but a disposable database on this machine whose name ends in `_test` (CI uses
 * `vcontrolhub_ci_test`; see AGENTS.md), so a mistyped DATABASE_URL can never point them at real data.
 */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

/** node-postgres also accepts `user@/database` with a missing host. */
function parseConnectionUrl(raw: string) {
  try {
    const url = new URL(raw);
    return { url, canonical: url.href };
  } catch {
    return { url: new URL(raw.replace("@/", "@___DUMMY___/")), canonical: raw };
  }
}

/** A loopback address, or a Unix socket directory, which is on this machine too. */
function isLocalHost(host: string) {
  return LOOPBACK_HOSTS.has(host.toLowerCase()) || host.startsWith("/");
}

export function assertDisposableTestDatabase(databaseUrl = process.env.DATABASE_URL): URL {
  let url: URL;
  let client: Client;
  try {
    const parsed = parseConnectionUrl(resolveDatabaseConnectionString(databaseUrl));
    url = parsed.url;
    if (!["postgres:", "postgresql:", "socket:"].includes(url.protocol)) throw new Error();
    if (/(?:^\?|&)[^=&]*%/.test(url.search)) throw new Error();
    const seen = new Set<string>();
    for (const key of url.searchParams.keys()) {
      const name = key.toLowerCase();
      if (seen.has(name) || ["dbname", "database", "user", "connectionstring"].includes(name)
        || (name === "db" && url.protocol !== "socket:")) throw new Error();
      seen.add(name);
    }
    // Prisma passes the serialized URL to pg, while other test clients pass the original string.
    client = new Client({ connectionString: parsed.canonical });
    if (databaseUrl !== parsed.canonical) {
      const raw = new Client({ connectionString: databaseUrl });
      if (raw.host !== client.host || raw.database !== client.database) throw new Error();
    }
  } catch {
    throw new Error("Database integration tests need DATABASE_URL to name a disposable loopback *_test database");
  }
  const { host, database } = client;
  // PostgreSQL truncates identifiers after 63 bytes. The disposable suffix must survive.
  if (!isLocalHost(host) || !database || !/^[A-Za-z0-9_]{1,58}_test$/.test(database)) {
    throw new Error(`Database integration tests refuse ${host}/${database}: use a disposable loopback database whose name ends in _test`);
  }
  // Put the resolved PGHOST back into hostless URLs with credentials before a fixture reuses them.
  if (url.hostname === "___DUMMY___") {
    url.hostname = "localhost";
    url.searchParams.set("host", host);
  }
  return url;
}
