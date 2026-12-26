// @vitest-environment node
import { expect, it, vi } from "vitest";
import { getPlatformDefaults } from "@/lib/settings/platform-defaults";
import { readPublicLogo } from "@/lib/settings/platform-logo";
import { GET } from "../route";

vi.mock("@/lib/auth/api-guard", () => ({
  withApiRoute: (_request: Request, _options: unknown, handle: () => Promise<Response>) => handle(),
}));
vi.mock("@/lib/settings/platform-defaults", () => ({ getPlatformDefaults: vi.fn() }));
vi.mock("@/lib/settings/platform-logo", () => ({ readPublicLogo: vi.fn() }));

it("serves only the configured image and falls back to the built-in icon on failure", async () => {
  const logo = "https://assets.example/logo.png";
  vi.mocked(getPlatformDefaults).mockResolvedValue({ logo, locale: "en", theme: "dark" });
  vi.mocked(readPublicLogo).mockResolvedValueOnce(Buffer.from([1, 2])).mockResolvedValueOnce(undefined);
  const request = new Request("https://hub.example/api/public/platform-logo?url=https://other.example", { headers: { host: "hub.example" } });
  const image = await GET(request);
  expect(readPublicLogo).toHaveBeenCalledWith(logo, "hub.example");
  expect(image.headers.get("content-type")).toBe("image/png");
  expect([...new Uint8Array(await image.arrayBuffer())]).toEqual([1, 2]);
  const fallback = await GET(request);
  expect(fallback.status).toBe(307);
  expect(fallback.headers.get("location")).toBe("/icon.png");
});
