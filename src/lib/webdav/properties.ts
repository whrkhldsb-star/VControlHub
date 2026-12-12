import { NotFoundError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { assertNotRecycled } from "@/lib/storage/archive-access";
import { isCaseInsensitiveStorageNode } from "@/lib/storage/path-utils";
import {
  MAX_PROPFIND_CHILDREN,
  buildWebDavHref,
  findEntry,
  listDirectChildren,
  loadNode,
  requireAccess,
  toPropFindItem,
  type WebDavContext,
} from "./handler-internals";
import { openRepresentation } from "./representation";
import { buildPatchResponse, buildPropFindMultistatus, parseDavProperties, parseDepth, type PropFindItem } from "./xml";

/** PROPPATCH: dead properties are not stored; verify write access and target existence before reporting 207. */
export async function handleWebDavPropPatch(ctx: WebDavContext, text = ""): Promise<Response> {
  const names = parseDavProperties(text, "PROPPATCH");
  await requireAccess(ctx.session, ctx.storageNodeId, ctx.relativePath, "write");
  const node = await loadNode(ctx.storageNodeId, ctx.session);
  const caseInsensitive = isCaseInsensitiveStorageNode(node);
  await assertNotRecycled(ctx.storageNodeId, ctx.relativePath, "write", node.driver, caseInsensitive);
  if (ctx.relativePath) {
    const entry = await findEntry(ctx.storageNodeId, ctx.relativePath, caseInsensitive);
    if (!entry) return new Response("Not Found", { status: 404 });
  }
  const body = buildPatchResponse(buildWebDavHref(ctx.storageNodeId, ctx.relativePath, false), Array.isArray(names) ? names : []);
  return new Response(body, { status: 207, headers: { "Content-Type": "application/xml; charset=utf-8" } });
}

export async function handleWebDavPropFind(
  ctx: WebDavContext,
  depthHeader: string | null,
  text = "",
): Promise<Response> {
  const depth = parseDepth(depthHeader);
  if (depth === null) return new Response("Invalid Depth", { status: 400 });
  const properties = parseDavProperties(text, "PROPFIND");
  if (depth === "infinity") {
    return new Response("Depth: infinity is not supported", { status: 403 });
  }

  await requireAccess(ctx.session, ctx.storageNodeId, ctx.relativePath, "read");
  const node = await loadNode(ctx.storageNodeId, ctx.session);
  const caseInsensitive = isCaseInsensitiveStorageNode(node);
  await assertNotRecycled(ctx.storageNodeId, ctx.relativePath, "read", node.driver, caseInsensitive);
  const items: PropFindItem[] = [];
  let listParent: string | null = null;

  if (!ctx.relativePath) {
    items.push({
      href: buildWebDavHref(ctx.storageNodeId, "", true),
      displayName: node.name,
      isCollection: true,
      lastModified: new Date(),
    });
    if (depth === 1) listParent = "";
  } else {
    const entry = await findEntry(ctx.storageNodeId, ctx.relativePath, caseInsensitive);
    if (!entry) throw new NotFoundError(t("backend.webdav.resourceNotFound"));
    const item = toPropFindItem(ctx.storageNodeId, entry);
    if (entry.entryType === "FILE") {
      const opened = await openRepresentation(node, ctx.relativePath, { metadataOnly: true, actorId: ctx.session.userId, teamId: ctx.session.currentTeamId });
      try {
        item.etag = opened.etag;
        item.contentLength = opened.size;
        item.lastModified = opened.lastModified;
      } finally { await opened.close(); }
    }
    items.push(item);
    if (depth === 1 && entry.entryType === "DIRECTORY") {
      listParent = entry.relativePath;
    }
  }

  if (listParent !== null) {
    const children = await listDirectChildren(ctx.storageNodeId, listParent, MAX_PROPFIND_CHILDREN, caseInsensitive);
    if (children.truncated) {
      // A silently short multistatus is worse than an error: sync clients read a
      // missing entry as a remote deletion.
      return new Response(
        t("backend.webdav.collectionTooLargeToList", {
          limit: String(MAX_PROPFIND_CHILDREN),
        }),
        { status: 507, headers: { "Content-Type": "text/plain; charset=utf-8" } },
      );
    }
    for (const child of children.rows) {
      items.push(toPropFindItem(ctx.storageNodeId, child));
    }
  }

  const xml = buildPropFindMultistatus(items, properties);
  return new Response(xml, {
    status: 207,
    headers: {
      "Content-Type": "application/xml; charset=utf-8",
      DAV: "1",
    },
  });
}
