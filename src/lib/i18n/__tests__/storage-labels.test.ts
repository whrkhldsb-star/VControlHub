import { describe, expect, it } from "vitest";

import { getStorageAccessLabel, getStorageConnectionLabel, getStorageDriverLabel } from "../domain-labels";
import { t } from "../translations";

const zh = (key: string, vars?: Record<string, string | number>) => t(key, "zh", vars);
const en = (key: string, vars?: Record<string, string | number>) => t(key, "en", vars);

describe("storage node labels", () => {
  it("uses the file Agent proxy description for both access and connection", () => {
    expect(getStorageAccessLabel(zh, "AGENT", "direct-url")).toBe("通过文件 Agent 代理访问");
    expect(getStorageConnectionLabel(en, { driver: "AGENT", basePath: "/data" })).toBe("Proxied through the file Agent");
  });

  it.each(["AGENT_FILE", "unknown", "constructor", "__proto__"])("keeps the name and SFTP defaults for %s", driver => {
    expect(getStorageDriverLabel(en, driver)).toBe(driver);
    expect(getStorageAccessLabel(zh, driver, "proxy")).toBe("经管理端 SFTP 中转下载");
    expect(getStorageAccessLabel(zh, driver, "direct-url")).toBe("优先直连存储服务器，不可用时回退到 SFTP 中转");
    expect(getStorageConnectionLabel(en, { driver, basePath: "/data", host: "example.com" })).toBe("root@example.com:22, root /data");
  });

  it("describes each access mode in the viewer's language", () => {
    expect(getStorageAccessLabel(zh, "LOCAL", "proxy")).toBe("由管理端直接读取，受控下载与预览");
    expect(getStorageAccessLabel(zh, "WEBDAV", "proxy")).toBe("经管理端代理 WebDAV，浏览器不接触上游凭据");
    expect(getStorageAccessLabel(zh, "SFTP", "proxy")).toBe("经管理端 SFTP 中转下载");
    expect(getStorageAccessLabel(en, "SFTP", "direct-url")).toBe("Direct from the storage server when possible, falling back to the SFTP relay");
  });

  it("says where a node keeps its files", () => {
    expect(getStorageConnectionLabel(zh, { driver: "LOCAL", basePath: "/srv/files" })).toBe("本机目录 /srv/files");
    expect(getStorageConnectionLabel(en, { driver: "WEBDAV", basePath: "/dav" })).toBe("WebDAV directory /dav");
    expect(getStorageConnectionLabel(zh, { driver: "SFTP", basePath: "/data", host: "203.0.113.10", port: 2222, username: "ops" }))
      .toBe("ops@203.0.113.10:2222，根目录 /data");
    // A node that reaches SFTP through its bound server has no host of its own.
    expect(getStorageConnectionLabel(zh, { driver: "SFTP", basePath: "/data", host: null })).toBe("绑定的服务器，根目录 /data");
  });
});
