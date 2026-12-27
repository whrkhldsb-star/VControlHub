import { Client } from "pg";
import { expect, it, vi } from "vitest";

import { getLockKeys } from "@/lib/concurrency/advisory-lock";
import { assertDisposableTestDatabase } from "@/test/assert-test-db";
import { closeTerminalRegistry, registerTerminalSession } from "../terminal-handover";

it.skipIf(process.env.RUN_DATABASE_INTEGRATION_TESTS !== "1")("allows handover after a timed-out terminal registration and a successful retry", async () => {
  const url = assertDisposableTestDatabase();
  const owner = new Client({ connectionString: url.href });
  const serverId = "terminal-timeout";
  const { k1, k2 } = getLockKeys("server-terminal-session", serverId);
  const canHandover = async () => {
    const { rows } = await owner.query("SELECT pg_try_advisory_lock($1,$2) AS acquired", [k1, k2]);
    return rows[0].acquired;
  };
  await owner.connect();
  try {
    url.searchParams.set("query_timeout", "1000");
    vi.stubEnv("DATABASE_URL", url.href);
    const revoked = vi.fn();
    const releaseOld = await registerTerminalSession("existing", revoked);
    await owner.query("SELECT pg_advisory_lock($1,$2)", [k1, k2]);
    await expect(registerTerminalSession(serverId, vi.fn())).rejects.toThrow("Query read timeout");
    expect(revoked).toHaveBeenCalledOnce();
    await owner.query("SELECT pg_advisory_unlock($1,$2)", [k1, k2]);

    const release = await registerTerminalSession(serverId, vi.fn());
    releaseOld();
    expect(await canHandover()).toBe(false);
    release();
    await expect.poll(canHandover).toBe(true);
  } finally {
    vi.unstubAllEnvs();
    await owner.end();
    await closeTerminalRegistry();
  }
});
