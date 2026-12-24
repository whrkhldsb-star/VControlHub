// @vitest-environment node
import { expect, it, vi } from "vitest";
import { ApiError } from "@/lib/http/api-client-error";
import { redirectForSession } from "../redirect-for-session";

it("preserves sign-in destinations, forces password changes and leaves permission refusals inline", () => {
  const router = { push: vi.fn() };
  expect(redirectForSession(new ApiError(401, {}), router)).toBe(true);
  expect(router.push).toHaveBeenLastCalledWith("/login?next=%2F");
  expect(redirectForSession(new ApiError(401, {}), router, "/backups")).toBe(true);
  expect(router.push).toHaveBeenLastCalledWith("/login?next=%2Fbackups");
  expect(redirectForSession(new ApiError(403, { code: "MUST_CHANGE_PASSWORD" }), router)).toBe(true);
  expect(router.push).toHaveBeenLastCalledWith("/account/password");
  expect(redirectForSession(new ApiError(403, { code: "FORBIDDEN" }), router)).toBe(false);
  expect(router.push).toHaveBeenCalledTimes(3);
});
