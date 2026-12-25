// @vitest-environment node
import { describe, expect, it } from "vitest";

import { renderDeploymentCommand } from "@/lib/deployment/variables";
import { classifyCommandRisk, classifyCommandRiskForTargets } from "../risk-classifier";
import { readTemplateCommand } from "../template-command";

const posix = (template: string, variables: Record<string, string>) => renderDeploymentCommand(template, variables);
const windows = (template: string, variables: Record<string, string>) => renderDeploymentCommand(template, variables, "cmd");

describe("a command made from a template, as a person would have typed it", () => {
  it("puts the values back where the template had them, quoted where they need it", () => {
    expect(readTemplateCommand(posix("systemctl status {{service}}", { service: "nginx" }))).toBe("systemctl status nginx");
    expect(readTemplateCommand(posix("rm -rf {{dir}}\necho done", { dir: "/srv/old files" }))).toBe("rm -rf '/srv/old files'\necho done");
    expect(readTemplateCommand(posix("echo \"hi {{who}}\" 'it is {{who}}' {{who}}", { who: "O'Neil $HOME" })))
      .toBe("echo \"hi O'Neil \\$HOME\" 'it is O'\\''Neil $HOME' 'O'\\''Neil $HOME'");
    expect(readTemplateCommand(posix("curl {{a}}{{b}}", { a: "https://x.test/", b: "a b" }))).toBe("curl https://x.test/'a b'");
  });

  it("reads the encoded launcher of a Windows server", () => {
    const sent = windows("sc query {{service}}", { service: "Spooler" });
    expect(sent).toMatch(/^powershell\.exe -NoProfile -NonInteractive -EncodedCommand /);
    expect(readTemplateCommand(sent)).toBe("sc query Spooler");
    expect(readTemplateCommand(windows("type \"{{dir}}\\log.txt\" & echo {{note}}", { dir: "C:\\My files", note: "a \"b\" & c" })))
      .toBe("type \"C:\\My files\\log.txt\" & echo \"a \"b\" & c\"");
    expect(readTemplateCommand(windows("dir {{dir}}", { dir: "C:\\old\\" }))).toBe("dir C:\\old\\");
  });

  it("leaves every other command alone, also one that only looks like the platform's", () => {
    expect(readTemplateCommand("rm -rf /srv/old")).toBeNull();
    expect(readTemplateCommand("sh -c 'echo hi' deploy 'x'")).toBeNull();
    const sent = posix("echo {{x}}", { x: "1" });
    expect(readTemplateCommand(sent + "; rm -rf /")).toBeNull();
    expect(readTemplateCommand(sent.replace("\n", "; rm -rf /\n"))).toBeNull();
    const launcher = Buffer.from(windows("echo {{x}}", { x: "1" }).split(" ").at(-1)!, "base64").toString("utf16le");
    const forged = Buffer.from(launcher + "\nRemove-Item C:\\ -Recurse -Force", "utf16le").toString("base64");
    expect(readTemplateCommand("powershell.exe -NoProfile -NonInteractive -EncodedCommand " + forged)).toBeNull();
  });
});

describe("the risk of a command made from a template", () => {
  it("is the risk of what runs, not of the wrapper around it", () => {
    expect(classifyCommandRisk(posix("systemctl status {{service}}", { service: "nginx" }))).toMatchObject({ level: "low", denylisted: false });
    expect(classifyCommandRisk(windows("sc query {{service}}", { service: "Spooler" }), "WINDOWS")).toMatchObject({ level: "low", denylisted: false });
    expect(classifyCommandRisk(windows("net stop {{service}} & net start {{service}}", { service: "Spooler" }), "WINDOWS").level).toBe("medium");
  });

  it("sees a value where it acts", () => {
    // The values stand after the last line of the program: a deletion on the line before it was judged without its target.
    expect(classifyCommandRisk(posix("rm -rf {{dir}}\necho done", { dir: "/" }))).toMatchObject({ level: "critical", denylisted: true });
    expect(classifyCommandRisk(posix("cat {{file}}", { file: "/etc/shadow" }))).toMatchObject({ level: "high", sensitivePath: true });
    expect(classifyCommandRisk(windows("rmdir /s /q {{dir}}", { dir: "C:\\old" }), "WINDOWS").reasons[0]).toBe("high.recursive_deletion");
    expect(classifyCommandRisk(windows("format {{disk}} /q /y", { disk: "D:" }), "WINDOWS")).toMatchObject({ level: "critical", denylisted: true });
  });

  it("still counts what a POSIX program does with its parameters directly", () => {
    expect(classifyCommandRisk(posix("echo {{note}}; rm -rf \"$@\"", { note: "/" })).level).toBe("critical");
  });

  it("keeps an encoded command nobody can read critical, and names the gravest reason first", () => {
    expect(classifyCommandRisk("powershell.exe -NoProfile -NonInteractive -EncodedCommand ZQBjAGgAbwA=", "WINDOWS")).toMatchObject({ level: "critical", denylisted: true });
    const both = classifyCommandRiskForTargets("rm -rf /srv/old", ["WINDOWS", "LINUX"]);
    expect(both.reasons[0]!.startsWith(both.level + ".")).toBe(true);
  });
});
