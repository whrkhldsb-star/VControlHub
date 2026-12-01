import { describe, expect, it } from "vitest";
import { classifyCommandRisk } from "@/lib/command/risk-classifier";
import { commandMentionsSensitivePath } from "@/lib/command/sensitive-paths";
import { GuacParser, instruction } from "@/lib/rdp/protocol";

describe("shell quoting in sensitive path assessments", () => {
  it.each([
    "python3 -I -c 'def out(**k): pass'",
    "grep -E 'a{1,3}' /var/log/app.log",
    'grep -F "**" /var/log/app.log',
    String.raw`grep -F \*\* /var/log/app.log`,
    "ls /var/log/'**'/*.log", "cat '/etc/shado?'", "find /var/log -name '*.log'",
  ])("does not interpret literal code or search patterns as shell expansion: %s", command => {
    expect(commandMentionsSensitivePath(command)).toBe(false);
    expect(classifyCommandRisk(command).sensitivePath).toBe(false);
  });

  it.each([
    "cat '/etc/shadow'", "cat /etc/'sh'adow", "cat /etc/shado?", "ls **",
    "cat '/etc/shado?' /etc/shado?", "cat --file='/etc/shado?' --file=/etc/'shado'?",
    "cat '/etc/'{shadow,gshadow}",
    "find /etc -iname 'shado?'", "rg --glob='*.pe?' text", "rg -g'*.pe?' text",
  ])("still checks literal paths and active expansion, even after an identical quoted word: %s", command => {
    expect(classifyCommandRisk(command).reasons).toContain("high.sensitive_path");
  });

  it("retains conservative wildcard checks for Windows cmdlets", () => {
    expect(classifyCommandRisk("Get-ChildItem '**'", "WINDOWS").sensitivePath).toBe(true);
  });
});

it("recognizes Redis inspections only in the command position", () => {
  expect(classifyCommandRisk("redis-cli -h cache -p 6379 INFO memory").level).toBe("medium");
  expect(classifyCommandRisk("redis-cli -n 3 PING").level).toBe("medium");
  for (const cmd of ["redis-cli INCR info", "redis-cli -h ping INCR count"]) {
    expect(classifyCommandRisk(cmd).reasons).toContain("high.redis_mutation");
  }
});

it("accepts coalesced RDP instructions at the per-instruction limit, including a split surrogate pair", () => {
  const rows: string[][] = [];
  const parser = new GuacParser(row => rows.push(row), 8);
  const frame = instruction("abc😀");
  const split = frame.indexOf("😀") + 1;
  parser.feed(frame.slice(0, split));
  parser.feed(frame.slice(split) + frame + frame);
  expect(rows).toEqual([["abc😀"], ["abc😀"], ["abc😀"]]);
  expect(() => parser.feed(instruction("abcd😀"))).toThrow("too large");
});
