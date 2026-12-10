import { sessionHasPermission } from "@/lib/auth/authorization";
import type { SessionPayload } from "@/lib/auth/session";

/** Who changes a snippet: its author, or whoever may change everyone's (the platform administrator). */
export type SnippetMutationActor = { userId?: string | null; canManageAll?: boolean };

/**
 * The override that lets someone edit and delete other people's snippets. It is gated on the far narrower
 * `role:manage`, never on `snippet:manage`, which every operator holds.
 */
export function snippetCanManageAll(session: Pick<SessionPayload, "roles" | "permissions">): boolean {
  return sessionHasPermission(session, "role:manage");
}

/**
 * Whether the actor may edit or delete a snippet. The list says it per row with the same rule that
 * updateSnippet and deleteSnippet enforce, so a reader is not offered Edit and Delete on a shared snippet that
 * the server then refuses to change.
 */
export function canMutateSnippet(ownerId: string | null, actor?: SnippetMutationActor): boolean {
  if (actor?.canManageAll) return true;
  return Boolean(ownerId && actor?.userId && ownerId === actor.userId);
}
