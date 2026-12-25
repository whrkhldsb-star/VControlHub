import { afterEach, describe, expect, it, vi } from "vitest";
import { publicWebdavConfig, encryptWebdavConfig } from "../node-config";
import { encrypt } from "@/lib/crypto/service";
import { resolveStorageWebDavCredentials } from "../webdav-credentials";

afterEach(() => vi.unstubAllEnvs());
describe("WebDAV persisted node configuration compatibility", () => {
  it("opens an endpoint-based node in the editor and retains its secret for the same identity", () => {
    vi.stubEnv("ENCRYPTION_KEY", "webdav-compat-fixture");
    const endpoint = "https://dav.example.com/root";
    const ciphertext = encrypt(JSON.stringify({ endpoint, authType: "bearer", token: "opaque" }));
    expect(publicWebdavConfig(ciphertext)).toMatchObject({ url: endpoint, hasToken: true });
    const saved = encryptWebdavConfig({ url: endpoint, authType: "bearer", token: "" }, ciphertext);
    expect(resolveStorageWebDavCredentials({ webdavConfigEncrypted: saved })).toEqual({ endpoint, authType: "bearer", token: "opaque" });
    expect(() => encryptWebdavConfig({ url: endpoint + "/other", authType: "bearer", token: "" }, ciphertext)).toThrow();
  });

  it("resolves the url-based configuration saved by service-nodes", () => {
    vi.stubEnv("ENCRYPTION_KEY", "webdav-compat-fixture");
    const webdavConfigEncrypted = encrypt(JSON.stringify({ url: "https://dav.example.com/root", authType: "basic", username: "alice", password: "secret" }));
    expect(resolveStorageWebDavCredentials({ webdavConfigEncrypted })).toEqual({ endpoint: "https://dav.example.com/root", authType: "basic", username: "alice", password: "secret" });
  });
});
