import type { Prisma } from "@prisma/client";
import { DEFAULT_IDENTITY_TEMPLATE_ID } from "@/lib/auth/identity-templates";
import { lockLiveCustomer } from "@/lib/auth/team-scope";
import { prisma } from "@/lib/db";
import { ConflictError, NotFoundError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { revokeDepartingCreatorShareLinks } from "./share-link-exit";

/** The live customer and existing identity template a membership may point at. */
export async function resolveCustomerMembershipTarget(teamId: string, identityTemplateId?: string | null, db: Prisma.TransactionClient = prisma) {
  await lockLiveCustomer(db, teamId);
  const templateId = identityTemplateId || DEFAULT_IDENTITY_TEMPLATE_ID;
  const [template] = await db.$queryRaw<{ id: string }[]>`SELECT id FROM identity_templates WHERE id = ${templateId} FOR KEY SHARE`;
  if (!template) throw new NotFoundError(t("backend.customer.templateNotFound"));
  return { teamId, identityTemplateId: templateId };
}

/**
 * Membership write inside the caller's transaction: moving an account out of
 * another customer drops the per-server and per-storage rows, which belonged
 * to the old customer's resources, revokes the share links it created there,
 * and the account's login preference follows.
 */
export async function applyCustomerMembership(
  tx: Prisma.TransactionClient,
  input: { teamId: string; userId: string; identityTemplateId: string },
  onlyIfUnassigned = false,
) {
  const previous = await tx.teamMember.findUnique({ where: { userId: input.userId }, select: { teamId: true } });
  if (previous && onlyIfUnassigned) throw new ConflictError(t("backend.customer.alreadyAssigned"));
  if (previous && previous.teamId !== input.teamId) {
    await tx.teamMember.delete({ where: { userId: input.userId } });
    await tx.userServerAccess.deleteMany({ where: { userId: input.userId } });
    await tx.userStorageAccess.deleteMany({ where: { userId: input.userId } });
    await revokeDepartingCreatorShareLinks(tx, input.userId, previous.teamId);
  }
  await tx.teamMember.upsert({
    where: { userId: input.userId },
    create: { teamId: input.teamId, userId: input.userId, identityTemplateId: input.identityTemplateId },
    update: { identityTemplateId: input.identityTemplateId },
  });
  await tx.user.update({ where: { id: input.userId }, data: { currentTeamId: input.teamId } });
}

/** Every live customer as `{ id, name }`, read in pages: pickers must not stop at 500. */
export async function listLiveCustomerOptions(): Promise<Array<{ id: string; name: string }>> {
  const all: Array<{ id: string; name: string }> = [];
  let cursor: { id: string; createdAt: Date } | undefined;
  for (;;) {
    const page: Array<{ id: string; name: string; createdAt: Date }> = await prisma.team.findMany({
      where: { deletedAt: null, ...(cursor ? { OR: [
        { createdAt: { gt: cursor.createdAt } }, { createdAt: cursor.createdAt, id: { gt: cursor.id } },
      ] } : {}) },
      select: { id: true, name: true, createdAt: true },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }], take: 500,
    });
    all.push(...page.map(({ id, name }) => ({ id, name })));
    if (page.length < 500) break;
    cursor = page.at(-1);
  }
  return all;
}
