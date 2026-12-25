// @vitest-environment node
import { expect, it, vi } from "vitest";
import { withApiCopyLocale } from "@/lib/i18n/api-copy";
import { runDirectServerCommand, type DirectChannelServer } from "../direct-channel";

vi.mock("@/lib/db", () => ({ prisma: {} }));

/** Why a server cannot be read was Chinese on an English page: only the assistant said which language it wanted. */
it("says why a server cannot be read in the language of the request, or in the one its caller names", async () => {
  const server = { id: "s1", name: "win-1", operatingSystem: "WINDOWS", managementMode: "DIRECT" } as DirectChannelServer;
  const read = (locale?: "zh" | "en") => runDirectServerCommand({ server, command: "hostname", teamId: null, access: {}, locale });
  await expect(withApiCopyLocale("en", () => read())).resolves.toMatchObject({ ok: false, error: expect.stringContaining("Windows server win-1") });
  await expect(withApiCopyLocale("zh", () => read())).resolves.toMatchObject({ ok: false, error: expect.stringContaining("Windows 服务器 win-1") });
  await expect(withApiCopyLocale("en", () => read("zh"))).resolves.toMatchObject({ ok: false, error: expect.stringContaining("Windows 服务器 win-1") });
});
