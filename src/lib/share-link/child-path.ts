import { prisma } from "@/lib/db";
import { hashShareToken } from "@/lib/share-link/service";

export async function resolveSharedChildPath(token: string, child: string | null) {
  const share = await prisma.shareLink.findUnique({
    where: { tokenHash: hashShareToken(token) },
    select: { entryType: true, path: true },
  });
  if (share?.entryType !== "DIRECTORY") return null;
  if (!child || child.split(/[\\/]/).some((part) => !part || part === "." || part === "..")) return null;
  const rootPath = share.path.replace(/\/+$/, "");
  return rootPath + "/" + child;
}
