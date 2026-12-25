import { describe, expect, it } from "vitest";
import { isProtectedHomePath } from "@/lib/ssh/sftp-access-control";

const reads = (path: string, home = "/home/ops", windows = false) => isProtectedHomePath(path, home, windows, false);
const writes = (path: string, home = "/home/ops", windows = false) => isProtectedHomePath(path, home, windows, true);

describe("what a restricted session may not touch in the login account's home", () => {
  it("neither reads nor writes an entry of the home whose name begins with a dot", () => {
    for (const path of [
      "/home/ops/.ssh/id_ed25519", "/home/ops/.bash_history", "/home/ops/.pgpass", "/home/ops/.docker/config.json",
      "/home/ops/.bash_aliases", "/home/ops/.local/bin/sudo", "/home/ops/.vimrc", "/home/ops/.config/fish/config.fish",
    ]) {
      expect(reads(path), path).toBe(true);
      expect(writes(path), path).toBe(true);
    }
  });

  it("reads, but does not write, the home itself and bin/", () => {
    for (const path of ["/home/ops", "/home/ops/", "/home/ops/bin", "/home/ops/bin/ls"]) {
      expect(reads(path), path).toBe(false);
      expect(writes(path), path).toBe(true);
    }
  });

  it("reads and writes everything else, a dot file further down included", () => {
    for (const path of ["/home/ops/work/app.log", "/home/ops/projects/app/.env.example", "/home/ops/binaries/tool"]) {
      expect(reads(path), path).toBe(false);
      expect(writes(path), path).toBe(false);
    }
  });

  it("on Windows, finds a dot entry behind trailing dots and spaces or a short name", () => {
    for (const path of ["C:/Users/alice/.ssh./authorized_keys", "C:/Users/alice/.bashrc .", "C:/Users/alice/SSH~1/id_ed25519"]) {
      expect(reads(path, "C:/Users/alice", true), path).toBe(true);
    }
    expect(writes("C:/Users/alice/BIN./tool.exe", "C:/Users/alice", true)).toBe(true);
    expect(reads("C:/Users/alice/Documents/report~1.docx", "C:/Users/alice", true)).toBe(false);
  });
});
