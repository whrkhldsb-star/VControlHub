// @vitest-environment node
import sharp from "sharp";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fetchWithPinnedDns } from "@/lib/security/pinned-fetch";
import { readPublicLogo, resolvePlatformLogo } from "./platform-logo";

vi.mock("@/lib/security/pinned-fetch", () => ({ fetchWithPinnedDns: vi.fn() }));
const upsert = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db", () => ({ prisma: { setting: { upsert } } }));

beforeEach(() => {
  vi.mocked(fetchWithPinnedDns).mockReset();
  upsert.mockReset();
});
afterEach(() => { vi.unstubAllEnvs(); });

it("prepares a committed image without holding the save open and shares it across server bundles", async () => {
  const { setSetting } = await import("./service");
  const saved = Promise.withResolvers<void>();
  const image = Promise.withResolvers<Response>();
  upsert.mockReturnValueOnce(saved.promise);
  vi.mocked(fetchWithPinnedDns).mockReturnValueOnce(image.promise);
  const url = "https://cdn.example/new-brand.png";
  const save = setSetting("platform.logo", url);
  expect(upsert).toHaveBeenCalledOnce();
  expect(fetchWithPinnedDns).not.toHaveBeenCalled();
  saved.resolve();
  await save;
  expect(fetchWithPinnedDns).toHaveBeenCalledOnce();

  vi.resetModules();
  const otherBundle = await import("./platform-logo");
  const pending = otherBundle.readPublicLogo(url, "hub.example");
  const png = await sharp({ create: { width: 64, height: 64, channels: 4, background: "#334455" } }).png().toBuffer();
  image.resolve(new Response(new Uint8Array(png), { headers: { "content-type": "image/png" } }));
  expect(await pending).toBeInstanceOf(Buffer);
  expect(await otherBundle.readPublicLogo(url)).toBe(await pending);
  expect(fetchWithPinnedDns).toHaveBeenCalledOnce();
});

it("skips a failed write and a logo on the configured site even without a request host", async () => {
  const { setSetting } = await import("./service");
  vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://hub.example");
  upsert.mockRejectedValueOnce(new Error("save failed"));
  await expect(setSetting("platform.logo", "https://cdn.example/deferred.png")).rejects.toThrow("save failed");
  await setSetting("platform.logo", "https://hub.example/api/public/platform-logo");
  expect(resolvePlatformLogo("https://hub.example/local.png", null)).toBe("/local.png");
  expect(fetchWithPinnedDns).not.toHaveBeenCalled();
});

it("resolves a versioned local image synchronously without fetching during document rendering", () => {
  expect(resolvePlatformLogo("https://hub.example/brand.png?v=2", "hub.example")).toBe("/brand.png?v=2");
  expect(resolvePlatformLogo("/brand.svg", "hub.example")).toBe("/brand.svg");
  expect(resolvePlatformLogo("https://user:pass@cdn.example/logo.png", "hub.example")).toBeUndefined();
  const icon = resolvePlatformLogo("https://cdn.example/brand.png", "hub.example");
  expect(icon).toMatch(/^\/api\/public\/platform-logo\?v=[a-f0-9]+$/);
  expect(resolvePlatformLogo("https://cdn.example/other.png", "hub.example")).not.toBe(icon);
  expect(fetchWithPinnedDns).not.toHaveBeenCalled();
});

it("resizes a public logo once for the favicon and navigation", async () => {
  const png = await sharp({ create: { width: 128, height: 64, channels: 4, background: "#334455" } }).png().toBuffer();
  vi.mocked(fetchWithPinnedDns).mockResolvedValueOnce(new Response(new Uint8Array(png), { headers: { "content-type": "image/png" } }));
  const url = "https://cdn.example/brand.png";
  const [navigation, favicon] = await Promise.all([readPublicLogo(url, "hub.example"), readPublicLogo(url, "hub.example")]);
  expect(fetchWithPinnedDns).toHaveBeenCalledOnce();
  expect(fetchWithPinnedDns).toHaveBeenCalledWith(new URL(url), expect.objectContaining({ method: "GET", redirect: "error" }));
  expect(favicon).toBe(navigation);
  expect(await sharp(navigation).metadata()).toMatchObject({ format: "png", width: 64, height: 32 });
});

it("falls back when an external logo is inaccessible, has the wrong media type or exceeds the byte budget", async () => {
  vi.mocked(fetchWithPinnedDns)
    .mockRejectedValueOnce(new Error("non-public address"))
    .mockResolvedValueOnce(new Response("<html>", { headers: { "content-type": "text/html" } }))
    .mockResolvedValueOnce(new Response(new Uint8Array(2 * 1024 * 1024 + 1), { headers: { "content-type": "image/png" } }));
  for (const name of ["unavailable", "html", "large"]) {
    expect(await readPublicLogo("https://cdn.example/" + name, "hub.example")).toBeUndefined();
  }
});
