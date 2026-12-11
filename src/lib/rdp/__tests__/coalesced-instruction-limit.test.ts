import { expect, it } from "vitest";
import { GuacParser, instruction } from "@/lib/rdp/protocol";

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
