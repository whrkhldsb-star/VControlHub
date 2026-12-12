import "server-only";

import { requirePermission } from "@/lib/auth/authorization";
import { withApiCopyLocale } from "@/lib/i18n/api-copy";
import { getServerLocale } from "@/lib/i18n/server-locale-cookie";
import { listSshKeys } from "@/lib/server/service";

export async function getServerFormOptions() {
  return withApiCopyLocale(await getServerLocale(), async () => {
    const session = await requirePermission("server:write");
    return { sshKeys: await listSshKeys(session) };
  });
}
