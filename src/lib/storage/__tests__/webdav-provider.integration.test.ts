// @vitest-environment node
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { afterEach, expect, it, vi } from "vitest";
import { createWebDavClient, type WebDavTransport } from "../webdav-client";
import { encryptWebDavConfig } from "../webdav-credentials";

// The provider chooses an unused port and announces it only when listening.
const provider = `
import sys
from cheroot.wsgi import Server
from wsgidav.wsgidav_app import WsgiDAVApp
app = WsgiDAVApp({
    "provider_mapping": {"/dav": sys.argv[1]},
    "simple_dc": {"user_mapping": {"*": {"tester": {"password": "fixture"}}}},
    "http_authenticator": {"accept_basic": True, "default_to_digest": False},
    "verbose": 0,
})
server = Server(("127.0.0.1", 0), app)
server.prepare()
print("READY", server.bind_addr[1], flush=True)
server.serve()
`;

afterEach(() => { vi.unstubAllEnvs(); });

function providerClient(origin: string, base: string, password: string) {
  // Rewrite only the test endpoint, including tagged URI and MOVE/COPY headers.
  const transport: WebDavTransport = (url, init) => {
    const headers = new Headers(init.headers);
    for (const name of ["Destination", "If"]) {
      const value = headers.get(name);
      if (value) headers.set(name, value.replaceAll(url.origin, origin));
    }
    return fetch(origin + url.pathname, { ...init, headers, redirect: "manual" });
  };
  vi.stubEnv("ENCRYPTION_KEY", "test-only-dav-key");
  return createWebDavClient({
    basePath: "/",
    webdavConfigEncrypted: encryptWebDavConfig({
      endpoint: "https://dav.example.com" + base, authType: "basic", username: "tester", password,
    }),
  }, { transport });
}

async function roundTrip(dav: ReturnType<typeof createWebDavClient>) {
  const folder = "vch-" + randomUUID();
  await dav.mkdir(folder);
  const name = folder + "/文 档#1.txt";
  await dav.write(name, "abcdef");
  expect((await dav.list(folder, true)).map(entry => entry.name)).toEqual(["文 档#1.txt"]);
  const file = await dav.stat(name, true, true);
  expect(file?.size).toBe(6);
  const partial = await dav.stream(name, { start: 1, end: 3 }, 6, file?.etag);
  expect(await new Response(partial).text()).toBe("bcd");
  const copy = folder + "/copy.txt";
  await dav.copy(name, copy);
  expect((await dav.read(copy)).toString()).toBe("abcdef");
  await dav.write(copy, "other contents");
  await expect(dav.rename(name, copy)).rejects.toMatchObject({ status: 412 });
  await expect(dav.delete(name, '"stale"')).rejects.toMatchObject({ status: 412 });
  expect((await dav.read(name)).toString()).toBe("abcdef");
  expect((await dav.read(copy)).toString()).toBe("other contents");
  await dav.rename(copy, folder + "/moved.txt");
  expect(await dav.stat(copy)).toBeNull();
  await dav.delete(folder + "/moved.txt");
  await dav.delete(name, file?.etag);
  expect(await dav.list(folder)).toEqual([]);
  await dav.delete(folder);
  return file?.etag;
}

it.skipIf(!process.env.VCH_TEST_WEBDAV_PYTHON)("round trips files and conditional moves through WsgiDAV", async () => {
  const folder = await mkdtemp(join(tmpdir(), "vch-dav-"));
  const child = spawn(process.env.VCH_TEST_WEBDAV_PYTHON!, ["-c", provider, folder], { stdio: ["ignore", "pipe", "inherit"] });
  const closed = once(child, "close");
  const lines = createInterface({ input: child.stdout });
  try {
    const ready = new Promise<string>((resolve, reject) => {
      lines.on("line", line => {
        const match = /^READY (\d+)$/.exec(line);
        if (match) resolve("http://127.0.0.1:" + match[1]);
      });
      child.once("error", reject);
      child.once("exit", () => reject(new Error("WebDAV provider exited before listening")));
    });
    const etag = await roundTrip(providerClient(await ready, "/dav", "fixture"));
    // WsgiDAV 4.3.3 ignores an absolute destination tag on MOVE. Its unquoted
    // getetag must never qualify the file for a version-pinned replacement.
    expect(etag).toBeUndefined();
  } finally {
    lines.close();
    child.kill();
    await closed;
    await rm(folder, { recursive: true, force: true });
  }
});

it.skipIf(!process.env.VCH_TEST_NEXTCLOUD_PORT)("round trips files and conditional moves through Nextcloud", async () => {
  const port = Number(process.env.VCH_TEST_NEXTCLOUD_PORT);
  const password = process.env.NEXTCLOUD_ADMIN_PASSWORD;
  if (!password || !Number.isInteger(port) || port < 1 || port > 65_535) throw new Error("Invalid Nextcloud fixture");
  const dav = providerClient("http://127.0.0.1:" + port, "/remote.php/dav/files/tester", password);
  await roundTrip(dav);

  // Nextcloud supplies a strong ETag and checks the destination URI tagged in the MOVE's If header.
  const folder = "vch-" + randomUUID();
  const destination = folder + "/target.txt";
  const stage = folder + "/stage.txt";
  await dav.mkdir(folder);
  await dav.write(destination, "original");
  await dav.write(stage, "replacement");
  const etag = (await dav.stat(destination))?.etag;
  expect(etag).toMatch(/^".+"$/);
  await expect(dav.rename(stage, destination, true, '"stale"')).rejects.toMatchObject({ status: 412 });
  expect((await dav.read(destination)).toString()).toBe("original");
  expect((await dav.read(stage)).toString()).toBe("replacement");
  await dav.rename(stage, destination, true, etag);
  expect(await dav.stat(stage)).toBeNull();
  expect((await dav.read(destination)).toString()).toBe("replacement");
  await dav.delete(destination);
  await dav.delete(folder);
});
