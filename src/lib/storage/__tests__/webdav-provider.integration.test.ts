// @vitest-environment node
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { expect, it, vi } from "vitest";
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
    const origin = await ready;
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
    const dav = createWebDavClient({
      basePath: "/",
      webdavConfigEncrypted: encryptWebDavConfig({
        endpoint: "https://dav.example.com/dav", authType: "basic", username: "tester", password: "fixture",
      }),
    }, { transport });
    await dav.mkdir("documents");
    const name = "documents/文 档#1.txt";
    await dav.write(name, "abcdef");
    expect((await dav.list("documents", true)).map(entry => entry.name)).toEqual(["文 档#1.txt"]);
    const file = await dav.stat(name, true, true);
    expect(file?.size).toBe(6);
    const partial = await dav.stream(name, { start: 1, end: 3 }, 6, file?.etag);
    expect(await new Response(partial).text()).toBe("bcd");
    const copy = "documents/copy.txt";
    await dav.copy(name, copy);
    await expect(dav.rename(name, copy)).rejects.toThrow();
    expect((await dav.read(copy)).toString()).toBe("abcdef");
    await dav.rename(copy, "documents/moved.txt");
    expect(await dav.stat(copy)).toBeNull();
    await dav.delete("documents/moved.txt");
    await dav.delete(name, file?.etag);
    expect(await dav.list("documents")).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
    lines.close();
    child.kill();
    await closed;
  }
});
