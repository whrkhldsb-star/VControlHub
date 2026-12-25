import { afterEach, describe, expect, it, vi } from "vitest";
import { sanitizeMagnetLink } from "@/lib/downloads/source-url";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("P2-7: magnet link sanitizer strips web-seeds and case-variant trackers", () => {
  it("strips ws, xs, as, unknown params, and uppercase/indexed private trackers while keeping xt/dn/xl/public tr", () => {
    const raw = [
      "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567",
      "dn=Ubuntu+ISO",
      "xl=1024",
      "ws=http%3A%2F%2F127.0.0.1%3A8080%2Fsecret",
      "xs=http%3A%2F%2F169.254.169.254%2Flatest",
      "as=http%3A%2F%2F10.0.0.1%2Ffile",
      "TR=http%3A%2F%2F127.0.0.1%3A6969%2Fannounce",
      "tr.1=http%3A%2F%2F192.168.1.1%2Fannounce",
      "tr=https%3A%2F%2Ftracker.opentrackr.org%3A443%2Fannounce",
    ].join("&");

    const sanitized = sanitizeMagnetLink(raw);
    expect(sanitized.url).toBe(
      "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567&dn=Ubuntu+ISO&xl=1024&tr=https%3A%2F%2Ftracker.opentrackr.org%3A443%2Fannounce",
    );
    expect(sanitized.droppedTrackers).toBe(5);
  });
});
