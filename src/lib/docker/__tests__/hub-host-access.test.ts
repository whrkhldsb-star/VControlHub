import { describe, expect, it } from "vitest";

import { ForbiddenError } from "@/lib/errors";
import { assertHubHostDockerAccess, mayUseHubHostDocker } from "../hub-host-access";
import type { SessionPayload } from "@/lib/auth/session";

/**
 * The hub host has no teamId, so the rule is the same one `serverTeamWhere`
 * applies to unassigned records: infrastructure that belongs to no team is for
 * platform managers, not implicitly shared with every tenant. `docker:manage`
 * alone is not enough — it ships in the default `operator` role.
 */
function session(overrides: Partial<SessionPayload>): SessionPayload {
  return {
    userId: "u_1",
    username: "op",
    roles: ["operator"],
    mustChangePassword: false,
    currentTeamId: "team_1",
    ...overrides,
  } as SessionPayload;
}

describe("the hub host's Docker daemon", () => {
  it("allows an admin", () => {
    expect(mayUseHubHostDocker(session({ roles: ["admin"] }))).toBe(true);
    expect(() => assertHubHostDockerAccess(session({ roles: ["admin"] }))).not.toThrow();
  });

  it("does not treat a direct team:manage grant as platform authority", () => {
    expect(mayUseHubHostDocker(session({ permissions: ["docker:manage", "team:manage"] } as never))).toBe(false);
  });

  it("refuses an operator, even one holding docker:manage", () => {
    expect(mayUseHubHostDocker(session({ permissions: ["docker:manage"] } as never))).toBe(false);
  });

  it("refuses the default operator role", () => {
    expect(mayUseHubHostDocker(session({}))).toBe(false);
  });

  it("refuses a missing session", () => {
    expect(mayUseHubHostDocker(null)).toBe(false);
  });

  it("answers 403 with an actionable message", () => {
    let refusal: unknown;
    try { assertHubHostDockerAccess(session({})); } catch (error) { refusal = error; }
    expect(refusal).toBeInstanceOf(ForbiddenError);
    expect((refusal as ForbiddenError).status).toBe(403);
    expect((refusal as ForbiddenError).message).toMatch(/server|服务器/);
  });
});
