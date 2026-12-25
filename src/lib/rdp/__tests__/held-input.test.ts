import { describe, expect, it } from "vitest";
import { HeldInput } from "../held-input";
import { instruction } from "../protocol";

describe("what a browser holds down on a desktop", () => {
  it("is let go of once: keys still down, and the mouse button where the pointer is", () => {
    const held = new HeldInput();
    for (const row of [["key", "65507", "1"], ["key", "99", "1"], ["key", "99", "0"], ["mouse", "10", "20", "1"], ["mouse", "30", "40", "1"]]) held.track(row);
    expect(held.letGo()).toBe(instruction("key", "65507", "0") + instruction("mouse", "30", "40", "0"));
    expect(held.letGo()).toBe("");
  });

  it("is nothing when the pointer only moves, and has a bound", () => {
    const held = new HeldInput();
    held.track(["mouse", "10", "20", "0"]);
    expect(held.letGo()).toBe("");
    for (let key = 0; key < 1_000; key += 1) held.track(["key", String(key), "1"]);
    expect(held.letGo().split(";")).toHaveLength(65);
  });
});
