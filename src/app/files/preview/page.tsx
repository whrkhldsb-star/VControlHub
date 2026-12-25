import { firstSearchParams } from "@/lib/http/first-search-param";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { matchesReloadEndpoint } from "@/lib/server/storage-endpoint";
import { getStorageFileNode } from "@/lib/storage";
import { requireSession } from "@/lib/auth/require-session";
import type { SessionPayload } from "@/lib/auth/session";
import { assertStorageAccess } from "@/lib/storage/access-control";
import { previewMimeType } from "@/lib/storage/client";
import { OFFICE_MIME_TYPES, ARCHIVE_MIME_TYPES, CSV_MIME_TYPES, MARKDOWN_MIME_TYPES, EXTENDED_TEXT_MIME_TYPES } from "@/lib/storage/mime-constants";
import { PageHeader, PageShell } from "@/components/page-shell";
import { Notice } from "@/components/ui-primitives";
import { ArrowLeft, File as FileIcon } from "@/components/icons";
import { MediaPreviewClient } from "@/components/media/media-preview-client";
import { TextPreviewClient } from "./text-preview-client";
import { MarkdownPreviewClient } from "./markdown-preview-client";
import { CsvPreviewClient } from "./csv-preview-client";
import { OfficePreviewClient } from "./office-preview-client";
import { ArchivePreviewClient } from "./archive-preview-client";
import { getServerLocale, t } from "@/lib/i18n/translations";
import { getStorageDriverLabel } from "@/lib/i18n/domain-labels";
import { ButtonLink } from "@/components/action-button";
import { buildSearchHref, containingFolderPath } from "@/lib/files/file-links";

export const dynamic ="force-dynamic";

type PreviewPageProps = {
  searchParams?: Promise<{
    href?: string;
    name?: string;
    type?: string;
    driver?: string;
    size?: string;
    nodeId?: string;
    relativePath?: string;
    line?: string;
    fileEntryId?: string;
    editable?: string;
    serverId?: string;
    reloadUnit?: string;
    reloadKind?: string;
  }>;
};

/* Fallback: detect type by file extension when MIME is generic/unknown */
function detectByExtension(name: string): { isMarkdown: boolean; isCsv: boolean; isText: boolean } {
  const ext = name.toLowerCase().split(".").pop() ?? "";
  const mdExts = ["md","mdx","markdown","mkd"];
  const csvExts = ["csv","tsv","tab"];
  const textExts = ["txt","log","json","jsonl","json5","yaml","yml","toml","ini","cfg","conf","js","jsx","ts","tsx","mjs","cjs","py","pyw","rb","rs","go","java","kt","c","cpp","h","hpp","sh","bash","zsh","fish","html","htm","xml","xsl","xslt","css","scss","sass","less","sql","php","lua","r","pl","ps1","bat","cmd","env","gitignore","dockerignore","editorconfig","prettierrc","eslintrc","tf","hcl","nix","dhall","svg","svelte","vue",
  ];
  return {
    isMarkdown: mdExts.includes(ext),
    isCsv: csvExts.includes(ext),
    isText: textExts.includes(ext),
  };
}

/**
 * The Edit button only for a viewer who may write this file. The link's `editable=1` is what the list
 * offered when it was made: a link kept from before a grant was narrowed, or typed by hand, opened the
 * editor for a read-only account, which learnt it on saving. The same check as the save's, on this path.
 */
async function mayEditPreviewedFile(session: SessionPayload, nodeId: string, relativePath: string) {
  if (!nodeId || !relativePath) return false;
  try {
    return (await assertStorageAccess({ session, storageNodeId: nodeId, relativePath, operation: "write" })).allowed;
  } catch {
    return false;
  }
}

function isAllowedPreviewHref(href: string): boolean {
  if (!href || !href.startsWith("/") || href.startsWith("//")) return false;
  return ["/api/files/","/api/storage/","/api/media/","/api/images/","/api/share/",
  ].some((prefix) => href.startsWith(prefix));
}

export default async function FilePreviewPage({ searchParams }: PreviewPageProps) {
  const query = await searchParams;
  const address = new URLSearchParams();
  for (const [key, value] of Object.entries(query ?? {})) {
    for (const part of Array.isArray(value) ? value : [value]) if (part !== undefined) address.append(key, part);
  }
  const session = await requireSession(`/files/preview${address.size ? `?${address}` : ""}`);
  const locale = await getServerLocale();

  const params = firstSearchParams(query);
  const requestedHref = params?.href ?? "";
  const href = isAllowedPreviewHref(requestedHref) ? requestedHref :"";
  const invalidHref = Boolean(requestedHref && !href);
  const name = params?.name ?? t("textPreview.preview.unknownFile", locale);
  const mimeType = previewMimeType(params?.type, name);
  const driver = params?.driver ?? "LOCAL";
  const size = params?.size ? Number(params.size) : 0;
  const nodeId = params?.nodeId ?? "";
  const relativePath = params?.relativePath ?? "";
  const line = Number(params?.line);
  const initialLine = Number.isSafeInteger(line) && line > 0 ? line : undefined;
  const fileEntryId = params?.fileEntryId ?? "";
  const editable = params?.editable === "1" && Boolean(fileEntryId) && await mayEditPreviewedFile(session, nodeId, relativePath);
  const reloadUnit = params?.reloadUnit ?? "";
  const reloadKind:"systemd" |"compose" | undefined =
    params?.reloadKind ==="compose"
      ?"compose"
      : params?.reloadKind ==="systemd"
        ?"systemd"
        : undefined;

  const source = editable && params?.serverId && reloadKind && sessionHasPermission(session, "server:ssh")
    && (reloadKind !== "compose" || sessionHasPermission(session, "docker:manage"))
    ? await getStorageFileNode(nodeId, session) : null;
  const serverId = source?.server && source.server.id === params?.serverId && matchesReloadEndpoint(source.server, source)
    ? source.server.id : undefined;
  const downloadUrl = href ? `${href}${href.includes("?") ?"&" :"?"}download=1` :"";
  // Back to the folder the file was opened from, not the root of every node.
  const backHref = nodeId ? buildSearchHref(containingFolderPath(relativePath), { nodeId }) : "/files";

  const isImage = mimeType.startsWith("image/") && mimeType !=="image/svg+xml";
  const isSvg = mimeType ==="image/svg+xml";
  const isVideo = mimeType.startsWith("video/");
  const isAudio = mimeType.startsWith("audio/");
  const isPdf = mimeType ==="application/pdf";

  // Primary MIME detection
  const isMarkdown = MARKDOWN_MIME_TYPES.includes(mimeType) || (mimeType.startsWith("text/") && mimeType !=="text/csv" && (name.toLowerCase().endsWith(".md") || name.toLowerCase().endsWith(".mdx") || name.toLowerCase().endsWith(".markdown")));
  const isCsv = CSV_MIME_TYPES.includes(mimeType);
  const isText =
    mimeType.startsWith("text/") ||
    EXTENDED_TEXT_MIME_TYPES.includes(mimeType);
  const isOffice = OFFICE_MIME_TYPES.includes(mimeType);
  const isArchive = ARCHIVE_MIME_TYPES.includes(mimeType);

  // Extension fallback when MIME is empty or generic
  const ext = detectByExtension(name);
  const genericMime = !mimeType || mimeType === "application/octet-stream" || mimeType === "text/plain";
  const resolvedIsMarkdown = isMarkdown || (genericMime && ext.isMarkdown);
  const resolvedIsCsv = isCsv || (genericMime && ext.isCsv);
  const resolvedIsText = isText || ext.isText || isSvg;

  const largeTextWarning = (resolvedIsText || resolvedIsMarkdown) && size > 512 * 1024;

  return (
    <PageShell>
        <PageHeader eyebrow={getStorageDriverLabel((key, vars) => t(key, locale, vars), driver)} title={name}>
          <ButtonLink href={backHref} variant="secondary" icon={<ArrowLeft aria-hidden />}>
            {t("textPreview.preview.backToFiles", locale)}
          </ButtonLink>
          {downloadUrl ? <a href={downloadUrl} data-action-button data-variant="outline">
            {t("textPreview.preview.download", locale)}
          </a> : null}
        </PageHeader>

        {/* Large file warning */}
        {invalidHref ? (
          <Notice tone="danger">
            {t("textPreview.preview.invalidHref", locale)}
          </Notice>
        ) : null}

        {/* Large file warning */}
        {largeTextWarning ? (
          <Notice tone="warning" className="mb-4">
            {t("textPreview.preview.largeWarning", locale, { size: (size / 1024 / 1024).toFixed(1) })}
          </Notice>
        ) : null}

        {/* Preview content */}
        <div data-card className="p-4 sm:p-6">
          {isImage && href ? (
            <div className="flex items-center justify-center">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={href}
                alt={name}
                className="max-h-[80vh] max-w-full rounded-2xl object-contain"
              />
            </div>
          ) : (isVideo || isAudio) && href ? (
            <MediaPreviewClient
              href={href}
              name={name}
              mimeType={mimeType}
              driver={driver}
            />
          ) : isPdf && href ? (
            <iframe
              src={href}
              title={name}
              className="h-[85vh] w-full rounded-2xl border-0"
            />
          ) : resolvedIsMarkdown && !initialLine && href ? (
            <MarkdownPreviewClient href={href} />
          ) : resolvedIsCsv && !initialLine && href ? (
            <CsvPreviewClient href={href} name={name} mimeType={mimeType} />
          ) : (resolvedIsText || resolvedIsMarkdown || resolvedIsCsv) && href ? (
            <TextPreviewClient key={`${href}:${initialLine ?? ""}`} href={href} name={name} initialLine={initialLine}
              fileEntryId={fileEntryId} editable={editable} driver={driver} nodeId={nodeId} relativePath={relativePath}
              serverId={serverId} reloadUnit={reloadUnit || undefined} reloadKind={reloadKind} />
          ) : isOffice && href ? (
            <OfficePreviewClient href={href} name={name} />
          ) : isArchive ? (
            <ArchivePreviewClient
              mayExtract={await mayEditPreviewedFile(session, nodeId, containingFolderPath(relativePath) || ".")}
              name={name}
              nodeId={nodeId}
              relativePath={relativePath}
              driver={driver}
            />
          ) : (
            <div className="flex flex-col items-center gap-4 py-16 text-[var(--text-secondary)]">
              <FileIcon size={48} className="text-[var(--text-muted)]" />
              <p>{t(downloadUrl ? "filesPage.downloadOnly" : "textPreview.preview.unsupported", locale)}</p>
              {downloadUrl ? (
                <a
                  href={downloadUrl}
                  data-action-button
                  data-variant="outline">
                  {t("textPreview.preview.downloadToView", locale)}
                </a>
              ) : null}
            </div>
          )}
        </div>
    </PageShell>
  );
}
