import { describe, expect, it, vi } from "vitest";

import {
  createShareDownloadTicket,
  extendShareViewPass,
  readShareDownloadTicket,
  readShareViewPass,
  SHARE_DOWNLOAD_TICKET_MAX_AGE_SECONDS,
} from "@/lib/share-link/download-ticket";

const verifyShareDownloadTicket = (ticket: string, tokenHash: string) => readShareDownloadTicket(ticket, tokenHash)?.shareId ?? null;

describe("share download ticket", () => {
  it("is bound to the share token hash", () => {
    const ticket = createShareDownloadTicket({ shareId: "share_1", tokenHash: "hash_a" });

    expect(verifyShareDownloadTicket(ticket, "hash_a")).toBe("share_1");
    expect(verifyShareDownloadTicket(ticket, "hash_b")).toBeNull();
  });

  it("lasts half an hour, not two minutes (S3-P2-6)", () => {
    vi.useFakeTimers();
    try {
      const ticket = createShareDownloadTicket({ shareId: "share_1", tokenHash: "hash_a" });
      // Two minutes used to lock a protected folder again while its list was still being read.
      vi.advanceTimersByTime(29 * 60 * 1000);
      expect(verifyShareDownloadTicket(ticket, "hash_a")).toBe("share_1");
      vi.advanceTimersByTime(60 * 1000 + 1);
      expect(verifyShareDownloadTicket(ticket, "hash_a")).toBeNull();
      expect(SHARE_DOWNLOAD_TICKET_MAX_AGE_SECONDS).toBe(30 * 60);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives a browser a pass for the files it was counted for, and nothing else (S3-P2-7)", () => {
    const first = extendShareViewPass(null, { shareId: "share_1", tokenHash: "hash_a", path: "movies/a.mp4" });
    const pass = readShareViewPass(first.value, "hash_a");
    expect(pass?.covers("share_1", "movies/a.mp4")).toBe(true);
    expect(pass?.covers("share_1", "movies/b.mp4")).toBe(false);
    expect(pass?.covers("share_2", "movies/a.mp4")).toBe(false);
    // Bound to the link, and signed with a key of its own: a download ticket is not a pass, nor the reverse.
    expect(readShareViewPass(first.value, "hash_b")).toBeNull();
    expect(readShareViewPass(createShareDownloadTicket({ shareId: "share_1", tokenHash: "hash_a" }), "hash_a")).toBeNull();
    expect(verifyShareDownloadTicket(first.value, "hash_a")).toBeNull();
    expect(readShareViewPass(first.value.slice(0, -2) + "xx", "hash_a")).toBeNull();
    const second = extendShareViewPass(pass, { shareId: "share_1", tokenHash: "hash_a", path: "movies/b.mp4" });
    const both = readShareViewPass(second.value, "hash_a");
    expect(both?.covers("share_1", "movies/a.mp4")).toBe(true);
    expect(both?.covers("share_1", "movies/b.mp4")).toBe(true);
    expect(second.maxAgeSeconds).toBe(6 * 60 * 60);
  });

  it("depends only on the control-plane signing key across gateway rotations", () => {
    try {
      vi.stubEnv("AUTH_SESSION_SECRET", "test-session-A");
      vi.stubEnv("STORAGE_DIRECT_ACCESS_SECRET", "test-gateway-A");
      const ticket = createShareDownloadTicket({ shareId: "share_1", tokenHash: "hash_a" });
      vi.stubEnv("STORAGE_DIRECT_ACCESS_SECRET", "test-gateway-B");
      expect(verifyShareDownloadTicket(ticket, "hash_a")).toBe("share_1");
      vi.stubEnv("AUTH_SESSION_SECRET", "test-session-B");
      expect(verifyShareDownloadTicket(ticket, "hash_a")).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
