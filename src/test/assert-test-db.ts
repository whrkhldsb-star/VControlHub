/**
 * PostgreSQL integration suites create, rewrite and delete rows across the whole schema. Refuse to run them
 * against anything but a disposable database on this machine whose name ends in `_test` (CI uses
 * `vcontrolhub_ci_test`; see AGENTS.md), so a mistyped DATABASE_URL can never point them at real data.
 */
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function assertDisposableTestDatabase(databaseUrl = process.env.DATABASE_URL): URL {
  let url: URL;
  try {
    url = new URL(databaseUrl ?? "");
  } catch {
    throw new Error("Database integration tests need DATABASE_URL to name a disposable loopback *_test database");
  }
  const name = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (!LOOPBACK_HOSTS.has(url.hostname) || !/^[A-Za-z0-9_]+_test$/.test(name)) {
    throw new Error(`Database integration tests refuse ${url.hostname}/${name}: use a disposable loopback database whose name ends in _test`);
  }
  return url;
}
