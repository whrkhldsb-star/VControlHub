import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AdvisoryLockBusyError, getLockKeys } from "@/lib/concurrency/advisory-lock";
import { lockStorageTransfer } from "../mutation-lock";
import { encryptWebdavConfig } from "../node-config";
import { transferRootIdentity } from "../transfer-root";

const connect = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db/lock-pools", () => ({ lockPool: () => ({ connect }) }));

const first = { nodeId: "a", path: "Photos" };
const second = { nodeId: "b", path: "Inbox" };
const keys = (namespace: string, path: string) => {
  const { k1, k2 } = getLockKeys(namespace, path);
  return [k1, k2];
};
function connection() {
  const client = Object.assign(new EventEmitter(), {
    query: vi.fn(async (_sql: string, _params?: number[]): Promise<void> => {}),
    release: vi.fn(),
  });
  connect.mockResolvedValueOnce(client);
  return client;
}

beforeEach(() => { vi.resetAllMocks(); });
afterEach(() => { vi.unstubAllEnvs(); });

it("binds a resumed move to its WebDAV account and endpoint across a basic password rotation", async () => {
  vi.stubEnv("ENCRYPTION_KEY", "transfer-root-test");
  const root = { id: "node", driver: "WEBDAV", basePath: "/", host: null, port: null, username: null, hostKeySha256: null, server: null };
  const identity = (password: string, username = "reader", url = "https://files.example.com/team") =>
    transferRootIdentity({ ...root, webdavConfigEncrypted: encryptWebdavConfig({ url, authType: "basic", username, password }) });
  const initial = await identity("old");
  expect(await identity("new")).toEqual(initial);
  expect(await identity("new", "another")).not.toEqual(initial);
  expect(await identity("new", "reader", "https://files.example.com/other")).not.toEqual(initial);
});

it("takes both trees in the same order in opposite directions, using one session per move", async () => {
  const outbound = connection();
  const inbound = connection();
  const [forward, reverse] = await Promise.all([
    lockStorageTransfer(first, second, { withQuota: true }),
    lockStorageTransfer(second, first, { withQuota: false }),
  ]);
  expect(connect).toHaveBeenCalledTimes(2);
  const exclusive = (client: typeof outbound) => client.query.mock.calls
    .filter(([sql]) => sql.startsWith("SELECT pg_advisory_xact_lock("))
    .map(([, params]) => params);
  const operations = [keys("storage-file-operation", "a:photos"), keys("storage-file-operation", "b:inbox")];
  const paths = [keys("storage-editable", "a:photos"), keys("storage-editable", "b:inbox")];
  expect(exclusive(outbound)).toEqual([...operations, keys("storage-quota", "b"), ...paths]);
  expect(exclusive(inbound)).toEqual([...operations, ...paths]);
  expect(forward.source).toMatchObject({ nodeId: "a", hasQuotaLock: false });
  expect(forward.target).toMatchObject({ nodeId: "b", hasQuotaLock: true });
  for (const client of [outbound, inbound]) {
    for (const root of ["a:", "b:"]) {
      expect(client.query).toHaveBeenCalledWith("SELECT pg_advisory_xact_lock_shared($1, $2)", keys("storage-editable", root));
    }
  }
  await Promise.all([forward.release(), reverse.release(), forward.source.release()]);
  for (const client of [outbound, inbound]) {
    expect(client.query).toHaveBeenLastCalledWith("ROLLBACK");
    expect(client.release).toHaveBeenCalledOnce();
  }
  expect(forward.target.assertHeld).toThrow();
});

it("fences both ends if the storage session disappears during a transfer", async () => {
  const client = connection();
  const move = await lockStorageTransfer(first, second, { withQuota: false });
  const lost = new Error("storage connection lost");
  client.emit("error", lost);
  expect(move.source.signal).toBe(move.target.signal);
  expect(move.source.signal.aborted).toBe(true);
  expect(move.target.assertHeld).toThrow();
  await move.release();
  expect(client.release).toHaveBeenCalledWith(lost);
  expect(client.listenerCount("error")).toBe(0);
});

it("rolls back the first subtree when the second lock is busy", async () => {
  const client = connection();
  client.query.mockImplementation(async (_sql, params) => {
    if (params?.[1] === keys("storage-file-operation", "b:inbox")[1]) {
      throw Object.assign(new Error("lock timeout"), { code: "55P03" });
    }
  });
  await expect(lockStorageTransfer(second, first, { withQuota: false })).rejects.toBeInstanceOf(AdvisoryLockBusyError);
  expect(client.query).toHaveBeenLastCalledWith("ROLLBACK");
  expect(client.release).toHaveBeenCalledOnce();
});
