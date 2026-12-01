import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { classifyCommandRisk } from "@/lib/command/risk-classifier";
import { commandMentionsSensitivePath, isSensitiveRemotePath } from "@/lib/command/sensitive-paths";
import { pinLocalArchiveDirectory, pinWindowsArchivePath } from "@/lib/storage/open-local-file";

const r = String.raw;

describe.runIf(process.platform === "win32")("R3 Opus Half A: Windows archive pins", () => {
  it("keeps the pinned chain fixed without blocking renames into its folders", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "vch-r3-pin-"));
    const sub = path.join(root, "sub");
    try {
      await mkdir(sub);
      const pinned = await pinLocalArchiveDirectory(root, "sub");
      try {
        // Saves, uploads and moves publish by renaming into a folder, which opens that folder for writing.
        await writeFile(path.join(root, "upload.tmp"), "a");
        await expect(rename(path.join(root, "upload.tmp"), path.join(root, "upload.txt"))).resolves.toBeUndefined();
        await writeFile(path.join(sub, "edit.tmp"), "b");
        await expect(rename(path.join(sub, "edit.tmp"), path.join(sub, "edit.txt"))).resolves.toBeUndefined();
        // The pinned components themselves can still be neither renamed nor replaced.
        await expect(rename(sub, path.join(root, "moved"))).rejects.toMatchObject({ code: expect.stringMatching(/EBUSY|EPERM|EACCES/) });
        await mkdir(path.join(root, "decoy"));
        await expect(rename(path.join(root, "decoy"), sub)).rejects.toMatchObject({ code: expect.stringMatching(/EBUSY|EPERM|EACCES/) });
      } finally {
        await pinned.close();
      }

      await writeFile(path.join(sub, "a.7z"), "archive");
      const archive = await pinWindowsArchivePath(root, "sub/a.7z", true);
      try {
        await writeFile(path.join(sub, "next.tmp"), "c");
        await expect(rename(path.join(sub, "next.tmp"), path.join(sub, "next.txt"))).resolves.toBeUndefined();
        await expect(rename(path.join(sub, "a.7z"), path.join(sub, "b.7z"))).rejects.toMatchObject({ code: expect.stringMatching(/EBUSY|EPERM|EACCES/) });
        await expect(writeFile(path.join(sub, "a.7z"), "swapped")).rejects.toMatchObject({ code: expect.stringMatching(/EBUSY|EPERM|EACCES/) });
      } finally {
        await archive.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);
});

describe("R3 Opus Half A: Windows sensitive-path classification", () => {
  it.each([
    // PowerShell expands wildcards in every component; backslashes are separators, not escapes.
    r`Get-Content C:\Users\bob\.ss?\id_rs?`,
    r`Get-Content "C:\Users\bob\.ss?\id_rs?"`,
    r`type C:\Users\bob\.s*\id_*`,
    r`Get-Content C:\Users\bob\.a?s\credentials`,
    r`Get-Content C:\ProgramData\ssh\ssh_host_ed25519_ke?`,
    r`Get-Content C:\ProgramData\s?h\ssh_host_ed25519_key`,
    r`Get-Content C:\ProgramData\vcontrolhu?\agent.json`,
    r`Get-Content -Path:C:\ProgramData\vcontrolhu?\agent.json`,
    r`Get-Content C:\app\.en?`,
    r`Get-Content C:\app\*.pe?`,
    r`Get-Content C:\Users\bob\AppData\Roaming\Microsoft\Windows\PowerShell\PSReadLine\ConsoleHost_histor?.txt`,
    // Drive-less and relative paths resolve on the system drive.
    r`Get-Content \ProgramData\ssh\ssh_host_ed25519_key`,
    r`Get-Content /ProgramData/ssh/ssh_host_ed25519_key`,
    r`Get-Content ..\..\ProgramData\ssh\ssh_host_ed25519_key`,
    r`Get-Content \ProgramData\vcontrolhub\agent.json`,
    r`Get-Content \inetpub\wwwroot\web.config`,
    // Win32 aliases: trailing dots/spaces and 8.3 short names.
    r`Get-Content C:\ProgramData\ssh.\ssh_host_ed25519_key`,
    r`Get-Content "C:\ProgramData\vcontrolhub \agent.json"`,
    r`Get-Content C:\ProgramData\vcontrolhub.\agent.json`,
    r`Get-Content C:\PROGRA~3\vcontrolhub\agent.json`,
  ])("never classifies a Windows credential read as low risk: %s", (command) => {
    const assessment = classifyCommandRisk(command, "WINDOWS");
    expect(assessment.sensitivePath).toBe(true);
    expect(assessment.level).toBe("high");
  });

  it.each([
    r`Get-Content C:\logs\app.log -Tail 50`,
    r`Get-ChildItem C:\logs\*.log`,
    r`Get-ChildItem C:\Users\bob\Documents\*`,
    r`Get-ChildItem C:\Users\*`,
    r`dir C:\inetpub\logs\*`,
    r`Get-Content D:\data\export-2026-*.csv`,
    r`Get-Content C:\Windows\System32\drivers\etc\hosts`,
    r`Get-ChildItem -Path C:\Windows\Temp\*.tmp`,
    r`Get-Service nginx`,
  ])("keeps ordinary Windows reads low risk: %s", (command) => {
    const assessment = classifyCommandRisk(command, "WINDOWS");
    expect(assessment.sensitivePath).toBe(false);
    expect(assessment.level).toBe("low");
  });

  it("recognizes Windows path aliases outside the command classifier", () => {
    expect(isSensitiveRemotePath(r`\ProgramData\ssh\ssh_host_ed25519_key`)).toBe(true);
    expect(isSensitiveRemotePath(r`\\?\C:\ProgramData\vcontrolhub\agent.json`)).toBe(true);
    expect(isSensitiveRemotePath(r`\\localhost\c$\ProgramData\vcontrolhub\agent.json`)).toBe(true);
    expect(isSensitiveRemotePath("/ProgramData/vcontrolhub./agent.json")).toBe(true);
    expect(isSensitiveRemotePath(r`C:\Users\bob\.SSH.\config`)).toBe(true);
    expect(isSensitiveRemotePath(r`C:\Users\bob\Desktop\notes.txt`)).toBe(false);
    expect(isSensitiveRemotePath("/etc/ssh/ssh_host_rsa_key.pub")).toBe(false);
  });
});

describe("R3 Opus Half A: absolute glob paths outside the canonical probe directories", () => {
  it.each([
    "cat /home/bob/.ss?/id_rs?",
    "cat /home/bob/.a?s/credentials",
    "cat /home/bob/.kub?/config",
    "cat /home/*/.bash_histor?",
    "cat /opt/app/*.pe?",
    "cat /opt/app/conf/server.ke?",
    "cat /var/www/.git-credential?",
    "cat /data/backup/terraform.tfstat?",
    "cat /etc/s?doers.d/90-cloud-init-users",
    "cat /r?n/secrets/db",
    "cat /srv/.config/gclou?/credentials.db",
  ])("flags %s", (command) => {
    expect(commandMentionsSensitivePath(command)).toBe(true);
    expect(classifyCommandRisk(command).level).toBe("high");
  });

  it.each([
    "ls /var/log/*",
    "cat /var/log/app/*.log",
    "grep error /var/log/*.log",
    "cat /srv/app/config/*.yml",
    "cat /home/bob/*",
    "du -sh /var/*",
    "ls /etc/nginx/conf.d/*.conf",
    "cat '/etc/shado?'",
    "ls /var/log/'**'/*.log",
  ])("keeps %s low risk", (command) => {
    expect(commandMentionsSensitivePath(command)).toBe(false);
    expect(classifyCommandRisk(command).level).toBe("low");
  });
});
