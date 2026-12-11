import { describe, expect, it } from "vitest";

import { readCookie, readCookieFromHeader } from "../request-cookie";

describe("readCookieFromHeader", () => {
  it("finds a cookie by its exact name, trimmed and percent-decoded", () => {
    expect(readCookieFromHeader("theme=dark; session=a%20b ;locale=en", "session")).toBe("a b");
    expect(readCookieFromHeader("theme=dark;locale=en", "locale")).toBe("en");
    expect(readCookieFromHeader("not_csrf_token=x; csrf_token=y", "csrf_token")).toBe("y");
  });

  it("keeps the first of two cookies with the same name", () => {
    expect(readCookieFromHeader("csrf_token=first; csrf_token=second", "csrf_token")).toBe("first");
  });

  it("keeps an equals sign inside the value", () => {
    expect(readCookieFromHeader("token=abc==", "token")).toBe("abc==");
  });

  it("answers null for a missing header, a missing cookie and an undecodable value", () => {
    expect(readCookieFromHeader(undefined, "session")).toBeNull();
    expect(readCookieFromHeader(null, "session")).toBeNull();
    expect(readCookieFromHeader("", "session")).toBeNull();
    expect(readCookieFromHeader("theme=dark", "session")).toBeNull();
    expect(readCookieFromHeader("session=%E0%A4%A", "session")).toBeNull();
  });

  it("returns an empty value as an empty string", () => {
    expect(readCookieFromHeader("session=", "session")).toBe("");
  });
});

describe("readCookie", () => {
  it("reads the Cookie header of a Fetch request", () => {
    const request = new Request("http://hub.test/", { headers: { cookie: "a=1; b=2" } });
    expect(readCookie(request, "b")).toBe("2");
    expect(readCookie(new Request("http://hub.test/"), "b")).toBeNull();
  });
});
