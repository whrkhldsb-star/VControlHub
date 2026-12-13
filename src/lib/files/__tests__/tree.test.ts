import { describe, expect, it } from "vitest";

import { getStorageNodeGroupKey, normalizeFilePath, resolveStorageNodeGroupedPath } from "../tree";

describe("file path helpers", () => {
  it("normalizes slashes, whitespace and empty segments", () => {
    expect(normalizeFilePath("  /var//log/../app  ")).toBe("var/log/../app");
    expect(normalizeFilePath("\\tmp\\ uploads ")).toBe("tmp/uploads");
    expect(normalizeFilePath(null)).toBe("");
  });

  it("resolves internal grouped paths back to their storage node and remote path", () => {
    const nodes = [
      { id: "cmps1rmyz00018qv26pty0w74", name: "198.51.100.45 存储", driver: "SFTP" },
      { id: "node_local_default", name: "本机默认存储", driver: "LOCAL" },
    ];
    const groupKey = getStorageNodeGroupKey(nodes[0]!);

    expect(groupKey).toBe("198.51.100.45 存储__cmps1rmy");
    expect(resolveStorageNodeGroupedPath(`${groupKey}/probe/new-folder`, nodes)).toEqual({
      node: nodes[0],
      groupPath: groupKey,
      remotePath: "probe/new-folder",
    });
  });
});
