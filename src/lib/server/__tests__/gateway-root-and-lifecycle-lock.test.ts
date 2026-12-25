import { describe, expect, it, vi } from "vitest";
import { pythonGatewaySource } from "@/lib/server/direct-gateway";

vi.mock("@/lib/concurrency/advisory-lock", () => ({
  acquireAdvisoryLock: vi.fn(async () => async () => {}),
}));

import { withServerExclusive, withServerInUse } from "@/lib/ssh/lifecycle-lock";
import { acquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";

describe("direct gateway root and server lifecycle lock", () => {
  it("hardens python direct gateway canonical root comparison and hex signature validation", () => {
    const src = pythonGatewaySource();
    expect(src).toContain("CANONICAL_ROOT = os.path.realpath(ROOT)");
    expect(src).toContain('re.fullmatch(r"[0-9a-fA-F]{64}", signature)');
  });

  it("reuses a server operation's lock inside the SSH transport", async () => {
    vi.mocked(acquireAdvisoryLock).mockClear();
    await withServerExclusive("srv-1", () => withServerInUse("srv-1", async () => "ok"));
    expect(acquireAdvisoryLock).toHaveBeenCalledTimes(1);
  });

  it("fails fast instead of self-deadlocking when upgrading a held shared lifecycle lock to exclusive", async () => {
    await expect(
      withServerInUse("srv-1", async () =>
        withServerExclusive("srv-1", async () => "unreachable"),
      ),
    ).rejects.toThrow(/Cannot upgrade shared server lifecycle lock to exclusive/);
  });
});
