import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";

import { classifyCommandRisk } from "@/lib/command/risk-classifier";
import { encodePowerShellProgram, readTemplateCommand } from "@/lib/command/template-command";
import {
  buildCommand,
  buildConfigProbeCommand,
  CONFIG_RESULT_MARKER,
  normalizeConfigContentForWrite,
  WINDOWS_STATUS_SCRIPT,
  windowsServiceStatusScript,
} from "../hosted-command-builder";

/** Undo POSIX single quoting (`'...'` with `'\''` escapes) of a builder command into its words. */
function shellWords(command: string): string[] {
  const words: string[] = [];
  let current = "";
  let inQuote = false;
  let started = false;
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (inQuote) {
      if (char === "'") inQuote = false;
      else current += char;
      continue;
    }
    if (char === "'") {
      inQuote = true;
      started = true;
    } else if (char === "\\" && command[index + 1] === "'") {
      current += "'";
      index += 1;
      started = true;
    } else if (char === " ") {
      if (started) words.push(current);
      current = "";
      started = false;
    } else {
      current += char;
      started = true;
    }
  }
  if (started) words.push(current);
  return words;
}

const CHANGE_ID = "cfg_0123456789abcdef0123456789abcdef";
const SHA = "b".repeat(64);

function decodePowerShell(command: string): string {
  const encoded = command.split("-EncodedCommand ")[1]!;
  return Buffer.from(encoded, "base64").toString("utf16le");
}

describe("modify_config atomic writer", () => {
  const write = (params: Record<string, unknown>) =>
    buildCommand("modify_config", { configPath: "/etc/nginx/nginx.conf", content: "worker_processes 2;", changeId: CHANGE_ID, ...params });

  it("contains ZERO literal protected paths and builds the backup root from segments", () => {
    const command = write({ expectedBeforeSha256: SHA })!;
    expect(command).not.toBeNull();
    expect(command).not.toContain("/var/backups");
    expect(command).not.toContain("var/backups/vcontrolhub-config");
    expect(command).not.toContain("/proc/self");
    expect(command).toContain('os.path.join(os.sep,"var","backups","vcontrolhub-config")');
    // The program itself never trips the sensitive-path classifier.
    expect(classifyCommandRisk(command).reasons).not.toContain("high.sensitive_path");
  });

  it("verifies backup files with fstat: regular file, st_nlink == 1 and owned by geteuid()", () => {
    const program = shellWords(write({})!)[3]!;
    expect(program).toContain("EU=os.geteuid()");
    expect(program).toContain("stat.S_ISREG(s.st_mode) and s.st_nlink==1");
    expect(program).toContain("s.st_uid!=EU");
    expect(program).toContain('fail("backup_untrusted")');
    // 0700 root and per-change directory, 0600 orig and meta.json, exclusive no-follow creation.
    expect(program).toContain("os.mkdir(ROOT,0o700)");
    expect(program).toContain("os.mkdir(cid,0o700,dir_fd=rfd)");
    expect(program).toContain("os.O_WRONLY|os.O_CREAT|os.O_EXCL|NF,0o600,dir_fd=dfd");
    expect(program).toContain('put_backup(cfd,"orig",before)');
    expect(program).toContain('put_backup(cfd,"meta.json"');
    // Atomic replace: temp file in the target directory, fsync, os.replace, directory fsync.
    expect(program).toContain("os.fsync(fd)");
    expect(program).toContain("os.replace(tmp,name,src_dir_fd=dfd,dst_dir_fd=dfd)");
    expect(program).toContain("os.fsync(dfd)");
    expect(program).toContain("os.O_NOFOLLOW");
  });

  it("compares and swaps against the reviewed beforeSha256 and verifies the backup digest", () => {
    const words = shellWords(write({ expectedBeforeSha256: SHA })!);
    const program = words[3]!;
    expect(words.slice(0, 3)).toEqual(["python3", "-I", "-c"]);
    expect(words[4]).toBe("write");
    expect(words[5]).toBe("/etc/nginx/nginx.conf");
    expect(words[7]).toBe(SHA);
    expect(words[8]).toBe(CHANGE_ID);
    expect(words[9]).toBe("0");
    expect(program).toContain('fail("before_changed"');
    expect(program).toContain('if sha(read_backup(cfd,"orig"))!=bsha:');
    expect(program).toContain(`"${CONFIG_RESULT_MARKER} "`);
    // The content travels compressed, never in a heredoc.
    expect(inflateSync(Buffer.from(words[6]!, "base64")).toString("utf8")).toBe("worker_processes 2;\n");
    expect(shellWords(write({ expectedBeforeSha256: "absent" })!)[7]).toBe("absent");
    expect(shellWords(write({ expectedBeforeSha256: "not a digest" })!)[7]).toBe("*");
  });

  it("forces mode 0600 and no compare-and-swap for a protected file", () => {
    const words = shellWords(buildCommand("modify_config", {
      configPath: "/srv/app/.env", content: "TOKEN=x", changeId: CHANGE_ID, expectedBeforeSha256: SHA,
    })!);
    expect(words[9]).toBe("1");
    expect(words[7]).toBe("*");
    expect(words[3]).toContain("mode=0o600 if prot else");
  });

  it("builds nothing for refused paths, a missing change id, or an injected change id", () => {
    expect(buildCommand("modify_config", { configPath: "/etc/shadow", content: "x", changeId: CHANGE_ID })).toBeNull();
    expect(buildCommand("modify_config", { configPath: "/root/.ssh/authorized_keys", content: "x", changeId: CHANGE_ID })).toBeNull();
    expect(buildCommand("modify_config", { configPath: "/var/backups/vcontrolhub-config/x/meta.json", content: "x", changeId: CHANGE_ID })).toBeNull();
    expect(buildCommand("modify_config", { configPath: "/etc/app.conf", content: "x" })).toBeNull();
    expect(buildCommand("modify_config", { configPath: "/etc/app.conf", content: "x", changeId: "x; reboot" })).toBeNull();
  });

  it("adds the final newline the old heredoc always wrote, and only that", () => {
    expect(normalizeConfigContentForWrite("a")).toBe("a\n");
    expect(normalizeConfigContentForWrite("a\n")).toBe("a\n");
    expect(normalizeConfigContentForWrite("")).toBe("");
    expect(normalizeConfigContentForWrite("x\0")).toBeNull();
  });

  it("restores only with an afterSha256 compare-and-swap or an explicit force", () => {
    const base = { configPath: "/etc/nginx/nginx.conf", backupId: CHANGE_ID };
    expect(buildCommand("rollback_config", base)).toBeNull();
    const cas = shellWords(buildCommand("rollback_config", { ...base, expectedAfterSha256: SHA })!);
    // The last word is the server-side protected classification ("0": a standard file gets its original mode back).
    expect(cas.slice(4)).toEqual(["restore", "/etc/nginx/nginx.conf", CHANGE_ID, SHA, "0"]);
    const program = cas[3]!;
    expect(program).toContain('fail("after_changed"');
    expect(program).toContain('if sha(orig)!=meta.get("sha256"):');
    expect(program).toContain('fail("backup_corrupt")');
    expect(program).not.toContain("/var/backups");
    const forced = shellWords(buildCommand("rollback_config", { ...base, force: true })!);
    expect(forced[7]).toBe("*");
    expect(buildCommand("rollback_config", { ...base, configPath: "/etc/shadow", force: true })).toBeNull();
    expect(buildCommand("rollback_config", { ...base, backupId: "../x", force: true })).toBeNull();
  });

  it("never builds a preview probe for refused or protected files", () => {
    expect(buildConfigProbeCommand("/etc/nginx/nginx.conf")).toMatch(/^python3 -I -c '/);
    expect(buildConfigProbeCommand("/srv/app/.env")).toBeNull();
    expect(buildConfigProbeCommand("/etc/shadow")).toBeNull();
    expect(buildConfigProbeCommand("relative.conf")).toBeNull();
  });

  it("hardens probe and write/restore against hardlinks, untrusted owners, concurrent writes, and raw probe secrets", () => {
    const probeProgram = shellWords(buildConfigProbeCommand("/etc/nginx/nginx.conf")!)[3]!;
    expect(probeProgram).toContain("s.st_nlink!=1");
    expect(probeProgram).toContain('error="hardlinked_file"');
    expect(probeProgram).toContain("s.st_uid!=EU");
    expect(probeProgram).toContain('error="untrusted_target"');
    expect(probeProgram).toContain("binary=True");
    expect(probeProgram).toContain("masked=True");
    expect(probeProgram).toContain("mask(txt)");
    expect(probeProgram).toContain("ds.st_mode&0o002");

    const writeProgram = shellWords(write({ expectedBeforeSha256: SHA })!)[3]!;
    expect(writeProgram).toContain('fail("hardlinked_file")');
    expect(writeProgram).toContain('fail("untrusted_target")');
    expect(writeProgram).toContain("os.makedirs(os.path.dirname(ROOT),0o755,exist_ok=True)");
    expect(writeProgram).toContain("fcntl.flock(lfd,fcntl.LOCK_EX)");
    expect(writeProgram).toContain("lfd=lock_path(rfd,path)");
    expect(writeProgram).toContain('"mode":orig_mode');

    const restoreProgram = shellWords(
      buildCommand("rollback_config", { configPath: "/etc/nginx/nginx.conf", backupId: CHANGE_ID, expectedAfterSha256: SHA })!,
    )[3]!;
    expect(restoreProgram).toContain("fcntl.flock(lfd,fcntl.LOCK_EX)");
    expect(restoreProgram).toContain("lfd=lock_path(rfd,path)");
    expect(restoreProgram).toContain("os.getpid()");
    expect(normalizeConfigContentForWrite("[REDACTED_CONFIG_CONTENT]")).toBeNull();
    expect(normalizeConfigContentForWrite("  [REDACTED_CONFIG_CONTENT]\n")).toBeNull();
  });

  it("compiles every embedded Python program cleanly and masks secrets inside the probe", () => {
    const pyBin = process.platform === "win32" ? "python" : "python3";
    const probeCheck = spawnSync(pyBin, ["--version"], { encoding: "utf8" });
    if (probeCheck.status !== 0) return;

    const programs: Record<string, string> = {
      config_probe: shellWords(buildConfigProbeCommand("/etc/nginx/nginx.conf")!)[3]!,
      config_write: shellWords(write({ expectedBeforeSha256: SHA })!)[3]!,
      config_restore: shellWords(
        buildCommand("rollback_config", { configPath: "/etc/nginx/nginx.conf", backupId: CHANGE_ID, expectedAfterSha256: SHA })!,
      )[3]!,
      open_readable: shellWords(buildCommand("read_file", { filePath: "/var/log/app.log", tail: 10 })!)[3]!,
    };

    const checker = `import json, os, sys
progs = json.loads(sys.stdin.read())
for name, src in progs.items():
    compile(src, name, "exec")
if not hasattr(os, "geteuid"):
    os.geteuid = lambda: 0
ns = {}
exec(progs["config_probe"].split("\\np=sys.argv[1]")[0], ns)
sample = 'PASSWORD="supersecret"\\nAuthorization: Bearer tok_abcdef1234567890\\npostgres://admin:pw1234@db.local/app'
masked = ns["mask"](sample)
assert "supersecret" not in masked, masked
assert "tok_abcdef1234567890" not in masked, masked
assert "pw1234" not in masked, masked
print("OK")`;

    const res = spawnSync(pyBin, ["-c", checker], {
      input: JSON.stringify(programs),
      encoding: "utf8",
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout.trim()).toBe("OK");
  });

  // End to end on Linux, with the backup root pointed at a temp directory owned by the test user.
  it.skipIf(process.platform !== "linux")("writes atomically, backs up, refuses a changed file, and restores", () => {
    const dir = mkdtempSync(join(tmpdir(), "vch-config-"));
    const root = join(dir, "backups");
    const target = join(dir, "etc", "app.conf");
    mkdirSync(join(dir, "etc"));
    writeFileSync(target, "old\n", { mode: 0o640 });
    const run = (command: string) => {
      const patched = command.replace('os.path.join(os.sep,"var","backups","vcontrolhub-config")', JSON.stringify(root));
      return spawnSync("sh", ["-c", patched], { encoding: "utf8" });
    };
    const trailer = (stdout: string) => JSON.parse(stdout.trim().split("\n").at(-1)!.slice(CONFIG_RESULT_MARKER.length + 1));
    try {
      const before = createHash("sha256").update("old\n").digest("hex");
      const stale = run(buildCommand("modify_config", { configPath: target, content: "new", changeId: CHANGE_ID, expectedBeforeSha256: SHA })!);
      expect(stale.status).toBe(3);
      expect(trailer(stale.stdout)).toMatchObject({ ok: false, error: "before_changed" });
      const applied = run(buildCommand("modify_config", { configPath: target, content: "new", changeId: CHANGE_ID, expectedBeforeSha256: before })!);
      expect(applied.status).toBe(0);
      const result = trailer(applied.stdout);
      expect(result).toMatchObject({ ok: true, status: "applied", beforeSha256: before, backupId: CHANGE_ID });
      expect(readFileSync(target, "utf8")).toBe("new\n");
      expect(statSync(target).mode & 0o777).toBe(0o640);
      expect(statSync(join(root, CHANGE_ID)).mode & 0o777).toBe(0o700);
      expect(statSync(join(root, CHANGE_ID, "orig")).mode & 0o777).toBe(0o600);
      writeFileSync(target, "edited by hand\n");
      const refused = run(buildCommand("rollback_config", { configPath: target, backupId: CHANGE_ID, expectedAfterSha256: result.afterSha256 })!);
      expect(trailer(refused.stdout)).toMatchObject({ ok: false, error: "after_changed" });
      const forced = run(buildCommand("rollback_config", { configPath: target, backupId: CHANGE_ID, force: true })!);
      expect(trailer(forced.stdout)).toMatchObject({ ok: true, status: "restored", restoredSha256: before });
      expect(readFileSync(target, "utf8")).toBe("old\n");
      expect(existsSync(join(dir, "etc", `.vch-${CHANGE_ID}.tmp`))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Windows Agent hosted tools", () => {
  it("runs a fixed non-interactive PowerShell status summary with no request value in it", () => {
    const command = buildCommand("get_status", { serverId: "x'; Remove-Item C:\\ -Recurse" }, undefined, "WINDOWS")!;
    expect(command).toMatch(/^powershell\.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand [A-Za-z0-9+/=]+$/);
    const script = decodePowerShell(command);
    expect(script).toBe(WINDOWS_STATUS_SCRIPT);
    expect(script.startsWith("$ErrorActionPreference = 'Stop'")).toBe(true);
    for (const section of ["=== OS ===", "=== UPTIME ===", "=== CPU ===", "=== MEMORY ===", "=== DISK ==="]) {
      expect(script).toContain(section);
    }
    expect(script).not.toContain("Remove-Item");
  });

  it("validates Windows service names strictly and probes with Get-CimInstance", () => {
    const command = buildCommand("check_service_status", { serviceName: "W3SVC" }, undefined, "WINDOWS")!;
    const script = decodePowerShell(command);
    expect(script).toContain("$ErrorActionPreference = 'Stop'");
    expect(script).toContain("$name = 'W3SVC'");
    expect(script).toContain("Get-CimInstance -ClassName Win32_Service");
    for (const bad of ["W3SVC'; Stop-Computer", "sv‘c", "*", "a[1]", "a\nb", "a".repeat(257), ""]) {
      expect(buildCommand("check_service_status", { serviceName: bad }, undefined, "WINDOWS"), bad).toBeNull();
      expect(windowsServiceStatusScript(bad)).toBeNull();
    }
    // The names a restart accepts: SQL Server's have a "$", Tomcat's a space.
    for (const good of ["wuauserv.helper_1-2", "MSSQL$SQLEXPRESS", "Tomcat (9)"]) {
      expect(buildCommand("check_service_status", { serviceName: good }, undefined, "WINDOWS"), good).not.toBeNull();
    }
  });

  it("passes the reviewed execute_command through verbatim (never wrapped or changed)", () => {
    const reviewed = 'powershell.exe -NoProfile -Command "Get-Service | Select -First 3"';
    expect(buildCommand("execute_command", { command: reviewed }, undefined, "WINDOWS")).toBe(reviewed);
    expect(buildCommand("execute_command", { command: "dir C:\\\\" }, undefined, "WINDOWS")).toBe("dir C:\\\\");
    expect(buildCommand("execute_command", { command: "   " }, undefined, "WINDOWS")).toBeNull();
  });

  it("restarts a Windows service with the services page's builder, and builds nothing for a name it refuses", () => {
    const command = buildCommand("restart_service", { serviceName: "MSSQL$SQLEXPRESS" }, undefined, "WINDOWS");
    expect(command).not.toBeNull();
    expect(readTemplateCommand(command!)).toContain("Restart-Service -Name 'MSSQL$SQLEXPRESS' -Force");
    expect(classifyCommandRisk(command!, "WINDOWS").level).toBe("medium");
    for (const bad of ["x'; Stop-Computer", "W3*", "VControlHubAgent", ""]) {
      expect(buildCommand("restart_service", { serviceName: bad }, undefined, "WINDOWS")).toBeNull();
    }
  });

  it.each(["modify_config", "rollback_config", "read_logs", "list_docker_containers", "get_docker_logs", "deploy_docker", "list_files", "search_files", "read_file"] as const)(
    "builds no command for the Linux-only tool %s on Windows",
    (actionType) => {
      expect(buildCommand(actionType, { serviceName: "W3SVC", configPath: "C:\\app.conf", content: "x", path: "C:\\", query: "x", containerId: "c", imageName: "nginx", containerName: "web" }, undefined, "WINDOWS")).toBeNull();
    },
  );

  it("encodes PowerShell as UTF-16LE base64", () => {
    expect(decodePowerShell(encodePowerShellProgram("Write-Output 'é'"))).toBe("Write-Output 'é'");
  });
});
