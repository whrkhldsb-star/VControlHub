import { headers } from "next/headers";
import { supportsWebDavDriver } from "@/lib/webdav/handler-internals";

import { requirePagePermission } from "@/lib/auth/page-guard";
import { listStorageNodes } from "@/lib/storage/service";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { PageShell, PageHeader, SurfacePanel } from "@/components/page-shell";
import { WebDavSetupPanel } from "@/components/storage/webdav-setup-panel";
import { getRecycleBinPage } from "@/lib/files/recycle-bin";
import { FilesSubpageNav } from "../files-subpage-nav";

export const dynamic = "force-dynamic";

export default async function FilesWebDavPage() {
  const session = await requirePagePermission("storage:read", { redirectTo: "/files/webdav" });
  const { pagination } = await getRecycleBinPage(session, { page: 1, pageSize: 1 });
  const locale = await getServerLocale();
  const nodes = await listStorageNodes(session);
  const headerStore = await headers();
  const host = (headerStore.get("x-forwarded-host") ?? headerStore.get("host") ?? "")
    .split(",")[0]
    ?.trim();
  const protocol = (headerStore.get("x-forwarded-proto") ?? "http").split(",")[0]?.trim();
  const origin = host ? `${protocol === "https" ? "https" : "http"}://${host}` : "";

  return (
    <PageShell>
      <PageHeader
        eyebrow={t("filesPage.eyebrow", locale)}
        title={t("filesPage.subPage.webdav", locale)}
        description={t("filesPage.subPage.webdavDesc", locale)}
      />
      <FilesSubpageNav recycleBinCount={pagination.totalItems} />
      {/* The page's header names it and says what it is for; the panel repeated both. */}
      <SurfacePanel>
        <WebDavSetupPanel
          origin={origin}
          nodes={nodes
            .filter((n) => supportsWebDavDriver(n.driver))
            .map((n) => ({ id: n.id, name: n.name, driver: n.driver }))}
        />
      </SurfacePanel>
    </PageShell>
  );
}
