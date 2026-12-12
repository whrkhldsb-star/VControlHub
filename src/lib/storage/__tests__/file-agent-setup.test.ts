/**
 * Fable UX audit, Wave 3B: storage, files, downloads, shares, sync, WebDAV and the file Agent.
 *
 * Each block names the finding it pins. The code under test runs for real; only what it reaches outside the
 * process (the database, the lock connection, the network) is stood in for. The same findings are also pinned
 * where their code lives: recycle-bin.test.ts, operation-job.test.ts, move-file-action.test.ts,
 * files-browser-spa.test.tsx, the share route tests and storage/actions.test.ts.
 */
import { readFileSync } from "node:fs";
import path from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";
import * as storagePageCopy from "@/lib/i18n/dictionaries/storage-page";
import {
  buildFileAgentCommands,
  buildFileAgentConfig,
  FILE_AGENT_CONFIG_PATH,
  isAbsoluteAgentRoot,
} from "@/lib/storage/file-agent-setup";

const source = (file: string) => readFileSync(path.join(process.cwd(), file), "utf8");
const fileAgentSource = (file: string) => source(`agent-files/internal/files/${file}`);

beforeEach(() => {
  vi.resetAllMocks();
});

describe("S3-P2-11: the file Agent", () => {
  const pairing = { hub: "https://hub.example.com", token: "vcf_secret", root: " /srv/backups ", writable: false };

  it("fills the configuration in, instead of handing over an empty root", () => {
    expect(JSON.parse(buildFileAgentConfig(pairing))).toEqual({ hub: "https://hub.example.com", token: "vcf_secret", root: "/srv/backups", writable: false });
    // Exactly the four fields the Agent accepts: it refuses a configuration with any other.
    expect(Object.keys(JSON.parse(buildFileAgentConfig({ ...pairing, writable: true })))).toEqual(["hub", "token", "root", "writable"]);
  });

  it("installs a protected config and enables the files-only Linux service", () => {
    const commands = buildFileAgentCommands({ ...pairing, platform: "linux" });
    expect(commands).toContain("useradd --system --gid vch-files");
    expect(commands).toContain("install -m 0755 ./vch-files /usr/local/bin/vch-files");
    expect(commands).toContain("install -m 0640 -o root -g vch-files /dev/stdin " + FILE_AGENT_CONFIG_PATH.linux);
    expect(commands).toContain('"root": "/srv/backups"');
    expect(commands).toContain("User=vch-files");
    expect(commands).toContain("ExecStart=/usr/local/bin/vch-files -config " + FILE_AGENT_CONFIG_PATH.linux);
    expect(commands).toContain("systemctl enable vch-files.service\nsystemctl restart vch-files.service");
  });

  it("writes BOM-free config and installs a protected Windows startup task", () => {
    const commands = buildFileAgentCommands({ ...pairing, root: "D:\\Backups", writable: true, platform: "windows" });
    expect(commands).toContain('"root": "D:\\\\Backups"');
    expect(commands).toContain('"writable": true');
    expect(commands).toContain("Protect-AgentPath $config $false");
    expect(commands).toContain("[System.IO.File]::WriteAllText($config, $json)");
    expect(commands).not.toContain("Set-Content");
    expect(commands).toContain("/inheritance:r");
    expect(commands).toContain("New-ScheduledTaskTrigger -AtStartup");
    expect(commands).toContain("Register-ScheduledTask -TaskName $taskName");
    expect(commands).toContain("Start-ScheduledTask -TaskName $taskName");
  });

  it.each(["linux", "windows"] as const)("keeps the HTTP opt-in in the %s service arguments only for HTTP", platform => {
    const commands = buildFileAgentCommands({ ...pairing, hub: "http://192.168.1.10:3000", platform });
    expect(commands).toMatch(/^(ExecStart=|\$arguments = ).+ -allow-insecure-http/m);
    expect(buildFileAgentCommands({ ...pairing, platform })).not.toContain("-allow-insecure-http");
  });

  it("knows an absolute shared directory from a relative one or a disk root", () => {
    for (const root of ["/srv/backups", " /data ", "/a/b/"]) expect(isAbsoluteAgentRoot(root, "linux"), root).toBe(true);
    for (const root of ["", "/", "//", "backups", "./backups", "D:\\Backups"]) expect(isAbsoluteAgentRoot(root, "linux"), root).toBe(false);
    for (const root of ["D:\\Backups", "c:/data"]) expect(isAbsoluteAgentRoot(root, "windows"), root).toBe(true);
    for (const root of ["", "D:\\", "D:", "Backups", "/srv/backups"]) expect(isAbsoluteAgentRoot(root, "windows"), root).toBe(false);
  });

  it("walks through the setup on the pairing card", () => {
    const card = source("src/app/storage/file-agent-pairing.tsx");
    expect(card).toContain("buildFileAgentCommands(setup)");
    expect(card).toContain('copy("commands", buildFileAgentCommands(setup))');
    expect(card).toContain('copy("config", buildFileAgentConfig(setup))');
    // The commands are copied once the directory is a usable one.
    expect(card).toContain("disabled={!rootReady}");
    for (const key of ["storagePage.agent.stepDirectory", "storagePage.agent.stepProgram", "storagePage.agent.stepCommands", "storagePage.agent.insecureHub", "storagePage.agent.tokenOnce"]) {
      expect(storagePageCopy.zh[key], key).toBeTruthy();
      expect(storagePageCopy.en[key], key).toBeTruthy();
    }
  });

  it("reads files with several hard links, and still changes only files with one (Go)", () => {
    const linux = fileAgentSource("regular_linux.go");
    const windows = fileAgentSource("regular_windows.go");
    // rsync --link-dest and rsnapshot backups consist of hard-linked files: they could be listed, never read.
    expect(linux).toMatch(/func readableLink\(_ \*os\.File, st os\.FileInfo\) bool \{\s+raw, ok := st\.Sys\(\)\.\(\*syscall\.Stat_t\)\s+return ok && raw\.Nlink >= 1/);
    expect(windows).toContain("i.NumberOfLinks >= 1 && i.FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT == 0");
    // The rule for changes is untouched.
    expect(linux).toMatch(/func singleLink\(_ \*os\.File, st os\.FileInfo\) bool \{\s+raw, ok := st\.Sys\(\)\.\(\*syscall\.Stat_t\)\s+return ok && raw\.Nlink == 1/);
    expect(windows).toContain("i.NumberOfLinks == 1 && i.FileAttributes&syscall.FILE_ATTRIBUTE_REPARSE_POINT == 0");

    const files = fileAgentSource("files.go");
    const operations = fileAgentSource("operations.go");
    // Only a read-only open may accept more links, and only where it was asked for.
    expect(files).toContain("!(singleLink(f, st) || (anyLinkCount && flags == os.O_RDONLY && readableLink(f, st)))");
    expect(files).toContain("return s.openRegularLinks(name, flags, false)");
    expect(files).toContain("return s.openRegularLinks(name, os.O_RDONLY, true)");
    // Reading and checksumming use it; the move's identity check and every write keep the strict open.
    expect(operations.match(/s\.openRegularForRead\(/g)).toHaveLength(1);
    expect(files).not.toContain("s.openRegularForRead(");
    expect(files).toContain("open := s.openRegularForRead");
    expect(files).toContain("open = func(name string) (*os.File, error) { return s.openRegular(name, os.O_RDONLY) }");
    expect(fileAgentSource("delete.go")).toContain("!singleLink(original, st)");
    for (const file of ["copy.go", "publish.go", "receipts.go", "delete.go"]) {
      const contents = fileAgentSource(file);
      expect(contents, file).not.toContain("openRegularForRead");
      expect(contents, file).not.toContain("readableLink");
    }
  });

  it("stops on SIGTERM, says why a poll failed, and names the way to an http hub (Go)", () => {
    const main = source("agent-files/main.go");
    const channel = fileAgentSource("channel.go");
    const origin = source("agent-files/internal/config/origin.go");
    expect(main).toContain("signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)");
    expect(channel).not.toContain("file Agent poll unavailable");
    expect(channel).toContain('log.Print("file Agent poll failed: " + failure)');
    expect(main).toContain('flag.Bool("allow-insecure-http", false,');
    expect(origin).toContain('case hub.Scheme == "http" && allowInsecureHTTP:');
    // Without the flag an http hub is still refused, now with the reason and the way out.
    expect(origin).toMatch(/case hub\.Scheme == "http":\s+return nil, errors\.New\("the hub address uses http/);
    const tests = source("agent-files/main_test.go");
    expect(tests).toContain("TestHubAddressNeedsHTTPSUnlessAllowed");
    expect(tests).toContain("TestPollFailureSaysWhy");
  });
});
