import { describe, expect, it } from "vitest";
import { plainPowerShellErrors } from "../powershell-errors";

const objs = (body: string) => `#< CLIXML\r\n<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04">${body}</Objs>`;
/** What `Stop-Service -Name 'no-such-service'` leaves on a Chinese Windows, started with -EncodedCommand. */
const STOP = objs([
  "Stop-Service : 找不到任何服务名称为“no-such-service”的服务。_x000D__x000A_", "所在位置 行:2 字符: 1_x000D__x000A_", "+ Stop-Service -Name 'no-such-service'_x000D__x000A_",
  "    + CategoryInfo          : ObjectNotFound: (no-such-service:String) [Stop-Service]&lt;x&gt; &amp; more_x000D__x000A_",
].map((line) => `<S S="Error">${line}</S>`).join(""));
const PROGRESS = '<Obj S="progress" RefId="0"><TN RefId="0"><T>System.Management.Automation.PSCustomObject</T></TN><MS><I64 N="SourceId">1</I64><PR N="Record"><AV>正在准备首次使用模块。</AV><AI>0</AI><SD> </SD></PR></MS></Obj>';

describe("what PowerShell says on stderr", () => {
  it("reads as on a console, its first line the reason", () => {
    expect(plainPowerShellErrors(STOP)).toBe([
      "Stop-Service : 找不到任何服务名称为“no-such-service”的服务。", "所在位置 行:2 字符: 1", "+ Stop-Service -Name 'no-such-service'",
      "    + CategoryInfo          : ObjectNotFound: (no-such-service:String) [Stop-Service]<x> & more", "",
    ].join("\n"));
  });

  it("keeps warnings, drops progress, and leaves the text of other programs around it", () => {
    expect(plainPowerShellErrors(objs(`${PROGRESS}<S S="warning">careful</S>`))).toBe("careful\n");
    expect(plainPowerShellErrors(objs(PROGRESS))).toBe("");
    expect(plainPowerShellErrors(`before\n${objs('<S S="Error">bad_x000D__x000A_</S>')}after`)).toBe("before\nbad\nafter");
    expect(plainPowerShellErrors("access denied")).toBe("access denied");
  });

  it("reads what is there of an answer that was cut", () => {
    expect(plainPowerShellErrors(STOP.slice(0, STOP.indexOf("</S>") + 30))).toBe("Stop-Service : 找不到任何服务名称为“no-such-service”的服务。\n");
    expect(plainPowerShellErrors("#< CLIXML")).toBe("");
  });
});
