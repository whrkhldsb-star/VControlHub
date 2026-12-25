import { spawnSync } from "node:child_process";
import { closeSync, mkdtempSync, mkdirSync, openSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildCommand, parseReadFileOutput } from "../hosted-command-builder";
import { isSensitiveRemotePath } from "@/lib/command/sensitive-paths";

describe("hosted AI command builder", () => {
  it("writes a config file through the atomic writer with a server-generated change id", () => {
    // Without the change id the server generates at proposal time there is nothing to back up into.
    expect(buildCommand("modify_config", { configPath: "/etc/nginx/nginx.conf", content: "worker_processes 2;" })).toBeNull();
    const command = buildCommand("modify_config", {
      configPath: "/etc/nginx/nginx.conf", content: "worker_processes 2;", changeId: "cfg_0123456789abcdef",
    });
    expect(command).not.toBeNull();
    expect(command).toMatch(/^python3 -I -c '/);
    expect(command).toContain(" write '/etc/nginx/nginx.conf' ");
    expect(command).not.toContain("AIEOF");
    expect(command).not.toContain("$(date");
  });

  it("single-quotes file paths handed to the file reader and find", () => {
    // read_file pages through the checked descriptor (start line, line limit, tail count, byte budget).
    const tail = buildCommand("read_file", { filePath: "/var/log/app log.txt", tail: 20 });
    expect(tail).toContain("'/var/log/app log.txt' file python3 -I -c ");
    expect(tail).toMatch(/ 1 1000 20 12000$/);
    expect(tail).not.toContain("tail -n");
    expect(buildCommand("list_files", { path: "/srv" })).toContain("'/srv' directory");
    expect(buildCommand("read_file", { filePath: "/etc/../etc/passwd" })).toBeNull();
    expect(buildCommand("read_file", { filePath: "/etc/passwd;id" })).toBeNull();
  });

  it.skipIf(process.platform !== "linux")("keeps mandatory credential exclusions for every search pattern", () => {
    const dir = mkdtempSync(join(tmpdir(), "hosted-search-"));
    try {
      for (const name of [".env.production", "id_rsa.old", "tls.KEY", "signing.jks", "ok.log"]) {
        writeFileSync(join(dir, name), "matching fixture\n");
      }
      symlinkSync(join(dir, "tls.KEY"), join(dir, "alias.log"));
      mkdirSync(join(dir, ".ssh"));
      writeFileSync(join(dir, ".ssh", "file.log"), "matching fixture\n");
      symlinkSync(join(dir, ".ssh"), join(dir, "linked-dir"));
      for (const filePattern of [undefined, "*", "*.log", ".env*", "id_rsa.*", "*.KEY", "*.jks"]) {
        const command = buildCommand("search_files", { path: dir, query: "matching", filePattern });
        const result = spawnSync("sh", ["-c", command!], { encoding: "utf8" });
        expect(result.status).toBe(0);
        const allowed = !filePattern || ["*", "*.log"].includes(filePattern);
        expect(result.stdout.trim(), filePattern).toBe(allowed ? `${dir}/ok.log:1:matching fixture` : "");
      }
      const searchLink = buildCommand("search_files", { path: join(dir, "linked-dir"), query: "matching" });
      const result = spawnSync("sh", ["-c", searchLink!], { encoding: "utf8" });
      expect(result.status).not.toBe(0);
      expect(result.stdout).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "linux")("lists a checked directory, reports missing directories and caps large results", () => {
    const dir = mkdtempSync(join(tmpdir(), "hosted-list-"));
    const list = (path: string) => spawnSync("sh", ["-c", buildCommand("list_files", { path })!], { encoding: "utf8" });
    try {
      expect(list(dir)).toMatchObject({ status: 0, stdout: "" });
      expect(list(join(dir, "missing")).status).not.toBe(0);
      mkdirSync(join(dir, ".ssh", "nested"), { recursive: true });
      symlinkSync(join(dir, ".ssh"), join(dir, "alias"));
      expect(list(join(dir, "alias", "nested")).status).not.toBe(0);
      for (let i = 0; i < 205; i++) writeFileSync(join(dir, "entry-" + i), "");
      const large = list(dir);
      expect(large.status).toBe(0);
      expect(large.stdout.trimEnd().split("\n")).toHaveLength(200);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "linux")("reads allowed links and refuses protected targets for both tail tools", () => {
    const dir = mkdtempSync(join(tmpdir(), "hosted-read-"));
    try {
      const privateDir = join(dir, ".ssh");
      mkdirSync(privateDir);
      writeFileSync(join(privateDir, "fixture"), "directory fixture\n");
      writeFileSync(join(dir, "fixture.KEY"), "name fixture\n");
      writeFileSync(join(dir, "regular.log"), "old\nrecent\n");
      symlinkSync(join(dir, "regular.log"), join(dir, "safe.log"));
      symlinkSync(join(dir, "fixture.KEY"), join(dir, "private.log"));
      symlinkSync(privateDir, join(dir, "alias-dir"));
      for (const type of ["read_file", "read_logs"] as const) {
        for (const relative of ["safe.log", "private.log", "alias-dir/fixture"]) {
          const path = join(dir, relative);
          const command = buildCommand(type, { filePath: path, logPath: path, tail: 1 });
          const result = spawnSync("sh", ["-c", command!], { encoding: "utf8" });
          if (relative === "safe.log") {
            expect(result.status).toBe(0);
            if (type === "read_file") {
              expect(parseReadFileOutput(result.stdout)).toMatchObject({
                meta: { startLine: 2, endLine: 2, totalLines: 2 }, content: "recent\n",
              });
            } else {
              expect(result.stdout).toBe("recent\n");
            }
          } else {
            expect(result.status).not.toBe(0);
            expect(result.stdout).toBe("");
          }
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== "linux")("tails the checked descriptor across a log rotation", () => {
    const dir = mkdtempSync(join(tmpdir(), "hosted-rotate-"));
    try {
      const path = join(dir, "service.log");
      writeFileSync(path, "opened log\n");
      // Rotate the log just as tail starts, after the descriptor has been checked.
      writeFileSync(join(dir, "tail"), [
        "#!/bin/sh",
        'mv "$FIXTURE_LOG" "$FIXTURE_LOG.1"',
        'echo replacement > "$FIXTURE_LOG"',
        'exec /usr/bin/tail "$@"',
      ].join("\n"), { mode: 0o755 });
      const command = buildCommand("read_logs", { logPath: path, tail: 1 });
      const result = spawnSync("sh", ["-c", command!], {
        encoding: "utf8", env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, FIXTURE_LOG: path },
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe("opened log\n");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps recursive search out of system secret stores and container/cluster state (D6-01)", () => {
    for (const path of [
      "/run", "/run/secrets", "/var/run", "/var/run/docker", "/var/lib/docker", "/var/lib/docker/containers",
      "/etc/kubernetes", "/etc/rancher", "/etc/rancher/k3s", "/etc/wireguard", "/var/lib/rancher", "/var/lib/kubelet",
      "/srv/app/secrets",
    ]) {
      expect(buildCommand("search_files", { path, query: "x", filePattern: "*" }), path).toBeNull();
    }
    const command = buildCommand("search_files", { path: "/etc", query: "PrivateKey", filePattern: "*" });
    expect(command).not.toBeNull();
    // The walker prunes these directory names at any depth, and skips these file names (case-insensitively).
    for (const dir of ["secrets", "wireguard", "kubernetes", "k3s", "rancher", "kubelet"]) {
      expect(command).toContain(`"${dir}"`);
    }
    for (const name of ["admin.conf", "k3s.yaml", "config.v2.json"]) {
      expect(command).toContain(`"${name}"`);
    }
    // It also prunes, by full path, every SENSITIVE_SYSTEM_PATHS tree (the Agent and config-backup trees).
    expect(command).toContain("opt\\/vcontrolhub-agent");
    expect(command).toContain("var\\/backups\\/vcontrolhub-config");
    expect(command).toContain("' tree python3 -I -c ");
    // Listing a parent directory stays allowed; only the recursive read is refused.
    expect(buildCommand("list_files", { path: "/run" })).not.toBeNull();
    expect(buildCommand("search_files", { path: "/var/log", query: "error", filePattern: "*.log" })).not.toBeNull();
  });

  it.skipIf(process.platform !== "linux")("skips nested secret stores during a recursive search", () => {
    const dir = mkdtempSync(join(tmpdir(), "hosted-search-secrets-"));
    try {
      for (const nested of ["secrets", "wireguard", "kubernetes", join("rancher", "k3s")]) {
        mkdirSync(join(dir, nested), { recursive: true });
        writeFileSync(join(dir, nested, "value.txt"), "matching fixture\n");
      }
      mkdirSync(join(dir, "containers", "abc"), { recursive: true });
      writeFileSync(join(dir, "containers", "abc", "config.v2.json"), "matching fixture\n");
      writeFileSync(join(dir, "admin.conf"), "matching fixture\n");
      writeFileSync(join(dir, "k3s.yaml"), "matching fixture\n");
      writeFileSync(join(dir, "ok.log"), "matching fixture\n");
      const command = buildCommand("search_files", { path: dir, query: "matching" });
      const result = spawnSync("sh", ["-c", command!], { encoding: "utf8" });
      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe(`${dir}/ok.log:1:matching fixture`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the unattended read tools out of credential files, key stores and device nodes", () => {
    // Their output goes to the AI provider and into the conversation with nobody approving the read.
    for (const path of [
      "/etc/shadow", "/etc/gshadow-", "/etc/sudoers", "/etc/sudoers.d/90-cloud", "/etc/ssh/ssh_host_ed25519_key",
      "/root/.ssh", "/root/.ssh/authorized_keys", "/home/app/.aws/credentials", "/srv/app/.env", "/srv/app/.env.production",
      "/opt/app/tls/server.key", "/opt/app/tls/cert.pem", "/home/app/.bash_history", "/home/app/.config/gcloud/x.json",
      "/dev/zero", "/proc/1/environ",
    ]) {
      expect(isSensitiveRemotePath(path), path).toBe(true);
      expect(buildCommand("read_file", { filePath: path }), path).toBeNull();
      expect(buildCommand("list_files", { path }), path).toBeNull();
      expect(buildCommand("search_files", { path, query: "x", filePattern: "*" }), path).toBeNull();
    }
    for (const path of ["/etc/ssh/sshd_config", "/etc/passwd", "/var/log/nginx", "/srv/app/env.example", "/home/app/.envrc.d", "/proc/cpuinfo", "/etc/ssh/ssh_host_ed25519_key.pub"]) {
      expect(isSensitiveRemotePath(path), path).toBe(false);
      expect(buildCommand("read_file", { filePath: path }), path).not.toBeNull();
    }
  });

  describe("read_file withholds private key blocks on the host", () => {
    // The shipped program, run on a real file as its stdin: any Python 3 will do, on any platform.
    const python = ["python3", "python"].find((bin) => spawnSync(bin, ["-I", "--version"], { timeout: 15_000 }).status === 0);
    const program = (() => {
      const command = buildCommand("read_file", { filePath: "/tmp/x.txt" })!;
      const start = command.lastIndexOf(" python3 -I -c '") + " python3 -I -c '".length;
      return command.slice(start, command.lastIndexOf("' 1 1000 0 12000")).replace(/'\\''/g, "'");
    })();
    const read = (content: string, args: Array<number | string>) => {
      const root = mkdtempSync(join(tmpdir(), "vch-read-pem-"));
      const file = join(root, "input.txt");
      writeFileSync(file, content);
      const fd = openSync(file, "r");
      try {
        const result = spawnSync(python!, ["-I", "-c", program, ...args.map(String)], { stdio: [fd, "pipe", "pipe"], encoding: "utf8", timeout: 30_000 });
        expect(result.stderr).toBe("");
        expect(result.status).toBe(0);
        return parseReadFileOutput(result.stdout);
      } finally {
        closeSync(fd);
        rmSync(root, { recursive: true, force: true });
      }
    };
    const body = Array.from({ length: 20 }, (_, i) => `KEYBYTES${String(i).padStart(2, "0")}b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQ`);
    const keyFile = [
      "# deploy key for app", "Host example", "  User deploy", "", "note=before",
      "-----BEGIN OPENSSH PRIVATE KEY-----", ...body, "-----END OPENSSH PRIVATE KEY-----",
      "note=after", "port=22", "done",
    ].join("\n") + "\n";

    it("tracks the block in the shipped program text", () => {
      expect(program).toContain("[REDACTED PRIVATE KEY]");
      expect(program).toContain("PRIVATE KEY-----");
    });

    it.skipIf(!python)("never prints key bytes for a page that starts inside the block", () => {
      // Lines 6..27 are the key: a page from line 10 has no BEGIN line for any later masker to find.
      const page = read(keyFile, [10, 5, 0, 12000]);
      expect(page.meta).toMatchObject({ startLine: 10, endLine: 14, returnedLines: 5, moreBefore: true, moreAfter: true, totalLines: 30 });
      expect(page.content).toBe("[REDACTED PRIVATE KEY]\n".repeat(5));
      for (const start of [6, 7, 15, 26, 27]) {
        const content = read(keyFile, [start, 1000, 0, 12000]).content;
        expect(content, `start ${start}`).not.toMatch(/KEYBYTES|BEGIN|END OPENSSH/);
        expect(content.endsWith("note=after\nport=22\ndone\n"), `start ${start}`).toBe(true);
      }
    });

    it.skipIf(!python)("keeps line numbers and everything outside the block", () => {
      const whole = read(keyFile, [1, 1000, 0, 12000]);
      expect(whole.meta).toMatchObject({ startLine: 1, endLine: 30, totalLines: 30, truncated: false });
      const lines = whole.content.split("\n");
      expect(lines.slice(0, 5)).toEqual(["# deploy key for app", "Host example", "  User deploy", "", "note=before"]);
      expect(lines.slice(5, 27)).toEqual(Array.from({ length: 22 }, () => "[REDACTED PRIVATE KEY]"));
      expect(lines.slice(27, 30)).toEqual(["note=after", "port=22", "done"]);
      // The page after the block reads normally again.
      expect(read(keyFile, [28, 1000, 0, 12000]).content).toBe("note=after\nport=22\ndone\n");
    });

    it.skipIf(!python)("withholds the block from a tail that starts inside it", () => {
      const tail = read(keyFile, [1, 1000, 6, 12000]);
      expect(tail.meta).toMatchObject({ startLine: 25, endLine: 30 });
      expect(tail.content).toBe("[REDACTED PRIVATE KEY]\n".repeat(3) + "note=after\nport=22\ndone\n");
    });

    it.skipIf(!python)("handles CRLF files, several keys, one-line keys and a key without its END line", () => {
      const crlf = read(keyFile.replace(/\n/g, "\r\n"), [12, 3, 0, 12000]);
      expect(crlf.content).toBe("[REDACTED PRIVATE KEY]\r\n".repeat(3));
      const two = [
        "a=1", "-----BEGIN RSA PRIVATE KEY-----", "FIRSTKEYBYTES", "-----END RSA PRIVATE KEY-----", "b=2",
        "-----BEGIN ENCRYPTED PRIVATE KEY-----", "SECONDKEYBYTES", "MORESECONDKEYBYTES", "-----END ENCRYPTED PRIVATE KEY-----", "c=3",
      ].join("\n") + "\n";
      expect(read(two, [3, 1000, 0, 12000]).content).toBe("[REDACTED PRIVATE KEY]\n[REDACTED PRIVATE KEY]\nb=2\n" + "[REDACTED PRIVATE KEY]\n".repeat(4) + "c=3\n");
      expect(read(two, [8, 1000, 0, 12000]).content).toBe("[REDACTED PRIVATE KEY]\n[REDACTED PRIVATE KEY]\nc=3\n");
      // A service-account JSON keeps its key on one line: withheld, and the block does not stay open.
      const json = '{\n  "private_key": "-----BEGIN PRIVATE KEY-----\\nJSONKEYBYTES\\n-----END PRIVATE KEY-----\\n",\n  "client_email": "svc@example.test"\n}\n';
      expect(read(json, [1, 1000, 0, 12000]).content).toBe('{\n[REDACTED PRIVATE KEY]\n  "client_email": "svc@example.test"\n}\n');
      // No END line: everything after the BEGIN line stays withheld.
      const open = "x=1\n-----BEGIN EC PRIVATE KEY-----\nOPENKEYBYTES1\nOPENKEYBYTES2\nOPENKEYBYTES3";
      expect(read(open, [4, 1000, 0, 12000]).content).toBe("[REDACTED PRIVATE KEY]\n[REDACTED PRIVATE KEY]");
      // A certificate is not a private key.
      const cert = "-----BEGIN CERTIFICATE-----\nPUBLICBYTES\n-----END CERTIFICATE-----\n";
      expect(read(cert, [2, 1000, 0, 12000]).content).toBe("PUBLICBYTES\n-----END CERTIFICATE-----\n");
    });
  });
});
