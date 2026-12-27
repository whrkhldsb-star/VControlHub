import { expect, it, vi } from "vitest";
import { createRateBaselines } from "../rate-baselines";

it("expires each source independently of the sweep and the other reporting clocks", () => {
  const samples = createRateBaselines<number>();
  const hour = 3_600_000;
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(0);
    samples.set("local", 0, 5);
    samples.set("remote", 1, 3);
    expect(samples.get("remote", hour + 2)).toBeUndefined();
    expect(samples.get("local", hour)).toBe(5);
    vi.setSystemTime(hour - 1);
    expect(samples.get("local", 0)).toBe(5);
    samples.set("local", 0, 42);
    vi.setSystemTime(hour + 1);
    expect(samples.get("local", 0)).toBeUndefined();
    samples.set("local", 0, 6);
    expect(samples.get("local", 0)).toBe(6);
    expect(createRateBaselines<number>().get("local", 0)).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it("bounds endpoint churn and evicts the least recently updated baseline first", () => {
  const samples = createRateBaselines<number>();
  for (let n = 0; n < 20_000; n++) samples.set(String(n), 0, n);
  samples.set("0", 1, 42);
  samples.set("next", 2, 10);
  expect(samples.get("0", 3)).toBe(42);
  expect(samples.get("1", 3)).toBeUndefined();
  expect(samples.get("next", 3)).toBe(10);
});
