/**
 * Sessions for route tests that keep the real `withApiRoute` guard, so that permission checks, body validation and error
 * answers all run for real. vi.mock has to stand in the test file itself:
 *
 *   vi.mock("@/lib/auth/api-session", async () => (await import("@/test/route-session-mock")).apiSessionModule);
 *   routeSession.current = platformSession();
 */
import type { SessionPayload } from "@/lib/auth/session";
import { ALL_PERMISSIONS, type Permission } from "@/lib/auth/rbac";

/** Who is signed in; null is nobody. */
export const routeSession: { current: SessionPayload | null } = { current: null };

/** What the guard reads of `@/lib/auth/api-session`. */
export const apiSessionModule = {
  getApiSession: async () => routeSession.current,
  requireApiSession: async () => routeSession.current ?? Response.json({ error: "unauthenticated" }, { status: 401 }),
  isSessionPayload: (value: unknown) => !(value instanceof Response),
};

/** A platform administrator, with every permission its role resolves to. */
export function platformSession(overrides: Partial<SessionPayload> = {}): SessionPayload {
  return { userId: "u_admin", username: "admin", roles: ["admin"], permissions: [...ALL_PERMISSIONS], currentTeamId: null, mustChangePassword: false, ...overrides };
}

/** An account of the customer "team_1". */
export function customerSession(permissions: Permission[], overrides: Partial<SessionPayload> = {}): SessionPayload {
  return { userId: "u_cust", username: "cust", roles: [], permissions, currentTeamId: "team_1", mustChangePassword: false, ...overrides };
}
