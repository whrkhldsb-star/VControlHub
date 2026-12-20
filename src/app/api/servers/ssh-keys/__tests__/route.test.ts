// @vitest-environment node
import { beforeEach, expect, it, vi } from "vitest";
import { MAX_NON_FILE_FORM_BYTES } from "@/lib/http/request-body";
import { POST } from "../route";

const mocks = vi.hoisted(() => ({ save: vi.fn(), audit: vi.fn(), revalidate: vi.fn() }));
const session = { userId: "admin", currentTeamId: "tenant", roles: ["admin"] };
vi.mock("@/lib/auth/require-api-permission", () => ({ requireApiPermission: async () => ({ session }) }));
vi.mock("@/lib/server/service", () => ({ createSshKey: mocks.save }));
vi.mock("@/lib/auth/audit-log", () => ({ auditUserAction: mocks.audit }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidate }));

beforeEach(() => { vi.clearAllMocks(); });

it("keeps the binary upload intact and leaves key material out of the response and audit", async () => {
  const option = { id: "key-1", name: "deploy", fingerprint: "SHA256:abc", description: null, teamId: "tenant" };
  mocks.save.mockResolvedValueOnce({ ...option, encryptedPrivateKey: "secret", encryptedPassphrase: "key-passphrase" });
  const bytes = Uint8Array.of(48, 130, 0, 255, 192, 128);
  const form = new FormData();
  form.append("name", "deploy");
  form.append("keyFile", new File([bytes], "key.der"));
  form.append("passphrase", "key-passphrase");
  const request = new Request("http://localhost/api/servers/ssh-keys", { method: "POST", body: form });
  request.headers.set("content-length", String((await request.clone().arrayBuffer()).byteLength));
  const response = await POST(request);
  expect(response.status).toBe(201);
  expect(mocks.save).toHaveBeenCalledWith(expect.objectContaining({
    session, createdById: "admin", keyFile: Buffer.from(bytes), privateKey: null, passphrase: "key-passphrase",
  }));
  expect(mocks.audit).toHaveBeenCalledWith("admin", "ssh_key.create", { name: "deploy" }, undefined, "tenant");
  expect(await response.json()).toEqual({ success: expect.any(String), sshKey: option });
});

it.each([[undefined, 411], [MAX_NON_FILE_FORM_BYTES + 1, 413]])("rejects unsafe declared size %s before parsing", async (size, status) => {
  const request = new Request("http://localhost/api/servers/ssh-keys", { method: "POST", body: new FormData() });
  if (size !== undefined) request.headers.set("content-length", String(size));
  const read = vi.spyOn(request, "formData");
  expect((await POST(request)).status).toBe(status);
  expect(read).not.toHaveBeenCalled();
  expect(mocks.save).not.toHaveBeenCalled();
});
