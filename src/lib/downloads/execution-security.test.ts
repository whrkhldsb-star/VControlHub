import { describe, expect, it } from "vitest";

import { transferFileViaSsh2 } from "./execution";

describe("relay transfer SSH trust", () => {
  it("refuses to send files or credentials to an unpinned SSH host", async () => {
    await expect(
      transferFileViaSsh2(
        { id: "srv-1", origin: "PLATFORM", host: "203.0.113.30", port: 22, username: "root", operatingSystem: "LINUX", managementMode: "DIRECT", connectionType: "PASSWORD", sshKeyId: null, password: "encrypted-password", hostKeySha256: null },
        "/tmp/local.iso",
        "/srv/files/remote.iso",
        "task-1",
        undefined,
        "0".repeat(64),
        (rename) => rename(),
        { lexical: "/srv/files", physical: "/srv/files" },
      ),
    ).rejects.toThrow(/host key|fingerprint|指纹/i);
  });
});
