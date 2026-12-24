// @vitest-environment node
import { NextResponse } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { expireCookieInStore, readPrefixedCookie, readPrefixedCookieFromStore } from "../cookie-prefix";
import { clearAuthCookies, setPendingLoginCookie, setSessionCookie, setSignInCookies } from "../login-cookies";

const written = (put: (response: NextResponse) => void) => {
  const response = NextResponse.json({});
  put(response);
  return Object.fromEntries(response.headers.getSetCookie().map((line) => {
    const [pair, ...attributes] = line.split("; ");
    return [pair!.slice(0, pair!.indexOf("=")), { value: pair!.slice(pair!.indexOf("=") + 1), attributes: attributes.filter((item) => !item.startsWith("Expires=")).sort().join("; ") }];
  }));
};
const LOCKED = "HttpOnly; Path=/; SameSite=lax; Secure", GONE = `HttpOnly; Max-Age=0; Path=/; SameSite=lax; Secure`;

beforeEach(() => {
  vi.stubEnv("AUTH_COOKIE_HOST_PREFIX", "true");
  vi.stubEnv("APP_SLUG", "hub");
});
afterEach(() => vi.unstubAllEnvs());

describe("reading a sign-in cookie", () => {
  it("takes the name a sub-domain cannot write before the one it can", () => {
    const store = new Map([["hub_session", { value: "from a sub-domain" }], ["__Host-hub_session", { value: "ours" }]]);
    expect(readPrefixedCookieFromStore(store, "hub_session")).toBe("ours");
    store.delete("__Host-hub_session");
    expect(readPrefixedCookieFromStore(store, "hub_session")).toBe("from a sub-domain");
    store.clear();
    expect(readPrefixedCookieFromStore(store, "hub_session")).toBeUndefined();
  });

  it("asks once for a name that carries the prefix itself", () => {
    const read = vi.fn(() => null);
    expect(readPrefixedCookie(read, "__Host-own")).toBeUndefined();
    expect(read.mock.calls).toEqual([["__Host-own"]]);
  });
});

describe("writing the cookies of a sign-in", () => {
  it("locks them to this host on HTTPS and expires the plain names", () => {
    expect(written((response) => setSignInCookies(response, "a.b", true, 600))).toEqual({
      "__Host-hub_session": { value: "a.b", attributes: `HttpOnly; Max-Age=600; Path=/; SameSite=lax; Secure` },
      hub_session: { value: "", attributes: GONE },
      // Readable by the page, which sends it back in a header.
      "__Host-csrf_token": { value: expect.stringMatching(/^[0-9a-f]{64}$/), attributes: "Max-Age=600; Path=/; SameSite=lax; Secure" },
      csrf_token: { value: "", attributes: "Max-Age=0; Path=/; SameSite=lax; Secure" },
      "__Host-hub_pending_2fa": { value: "", attributes: GONE },
      hub_pending_2fa: { value: "", attributes: GONE },
    });
  });

  it("writes plain names over HTTP, and locks an owner's own name like the others", () => {
    expect(written((response) => setPendingLoginCookie(response, "t", false))).toEqual({ hub_pending_2fa: { value: "t", attributes: "HttpOnly; Max-Age=300; Path=/; SameSite=lax" } });
    vi.stubEnv("AUTH_SESSION_COOKIE_NAME", "own_session");
    const end = new Date(Date.now() + 60_000);
    expect(written((response) => setSessionCookie(response, "a.b", true, { expires: end }))).toEqual({ "__Host-own_session": { value: "a.b", attributes: LOCKED }, own_session: { value: "", attributes: GONE } });
  });

  it("expires every cookie under both names, with the attributes it was written with", () => {
    const signedIn = written((response) => setSignInCookies(response, "a.b", true, 600)), signedOut = written((response) => clearAuthCookies(response, true));
    expect(Object.keys(signedOut).sort()).toEqual(Object.keys(signedIn).sort());
    for (const [name, { value, attributes }] of Object.entries(signedOut)) {
      expect({ value, attributes }, name).toEqual({ value: "", attributes: signedIn[name]!.attributes.replace("Max-Age=600", "Max-Age=0") });
    }
  });

  it("expires a refused cookie in a request's own store, the locked one as Secure", () => {
    const set = vi.fn();
    expireCookieInStore({ set }, "hub_pending_2fa");
    expect(set.mock.calls).toEqual([
      ["hub_pending_2fa", "", { httpOnly: true, sameSite: "lax", path: "/", maxAge: 0 }],
      ["__Host-hub_pending_2fa", "", { httpOnly: true, sameSite: "lax", secure: true, path: "/", maxAge: 0 }],
    ]);
  });
});
