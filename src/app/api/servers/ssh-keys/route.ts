import { z } from "zod";
import { withApiRoute } from "@/lib/auth/api-guard";
import { GENERAL_WRITE_LIMIT } from "@/lib/http/rate-limit-presets";
import { apiCopy } from "@/lib/i18n/api-copy";
import { serverT } from "@/lib/i18n/server-locale";
import { auditUserAction } from "@/lib/auth/audit-log";
import { apiError } from "@/lib/http/api-error";
import { rejectOversizedFormBody } from "@/lib/http/form-body-limit";
import { MAX_NON_FILE_FORM_BYTES } from "@/lib/http/request-body";
import { createSshKey } from "@/lib/server/service";
import { containsNul } from "@/lib/text/strip-nul";
import { profileFailure, refreshProfiles } from "../mutation";
import { createTarget } from "../profile-input";
import { jsonResponse } from "@/lib/http/json-response";

// Preserve binary DER uploads as bytes. A pasted key is used only when the file input is empty.
const keyForm = z.object({
  name: z.string(),
  publicKey: z.string().default(""),
  privateKey: z.string().optional(),
  keyFile: z.file().optional(),
  passphrase: z.string().optional(),
  targetTeamId: z.string().optional(),
});

export async function POST(request: Request) {
  return withApiRoute(request, {
    permission: "server:write",
    enforceExpectedTeam: true,
    rateLimit: GENERAL_WRITE_LIMIT,
    errorMessage: apiCopy("apiCopy.operation.failed.4e1af7c7"),
  }, async ({ session }) => {
    const tr = await serverT();
    const rejected = rejectOversizedFormBody(request, MAX_NON_FILE_FORM_BYTES, {
      tooLargeMessage: apiCopy("apiCopy.request.body.too.large.c49c1143"),
    });
    if (rejected) return rejected;
    const form = await request.formData().catch(() => null);
    const parsed = keyForm.safeParse(form && Object.fromEntries(form));
    if (!parsed.success || containsNul(parsed.data)) {
      return apiError(400, tr("serversPage.action.sshKeyCreateFailed"), "VALIDATION_FAILED");
    }
    const { name, publicKey, privateKey, keyFile, passphrase, targetTeamId } = parsed.data;
    const target = await createTarget(session, targetTeamId, tr);
    try {
      const saved = await createSshKey({
        name, publicKey, privateKey: privateKey || null,
        keyFile: keyFile?.size ? Buffer.from(await keyFile.arrayBuffer()) : null,
        passphrase: passphrase || null,
        createdById: target.userId,
        session: target,
      });
      await auditUserAction(target.userId, "ssh_key.create", { name }, undefined, target.currentTeamId);
      refreshProfiles(false);
      const { id, fingerprint, description, teamId } = saved;
      return jsonResponse({
        success: tr("serversPage.action.sshKeyCreated"),
        sshKey: { id, name: saved.name, fingerprint, description, teamId },
      }, { status: 201 });
    } catch (error) {
      return profileFailure(error, tr("serversPage.action.sshKeyCreateFailed"));
    }
  });
}
