import type { Prisma } from "@prisma/client";
import { sessionHasPermission } from "@/lib/auth/authorization";
import { localizeBuiltinTemplate } from "@/lib/command-template/builtin-labels";
import { commandTemplateScopeWhere, seedBuiltinTemplates } from "@/lib/command-template/service";
import { canReadTemplateBody } from "@/lib/command-template/visibility";
import { prisma } from "@/lib/db";
import { ValidationError } from "@/lib/errors";
import { apiCopy } from "@/lib/i18n/api-copy";
import type { SessionScope } from "./service";

const pickerSelect = {
  id: true, name: true, description: true, isBuiltin: true, createdById: true, command: true, variables: true,
} as const;
type PickerRow = Prisma.CommandTemplateGetPayload<{ select: typeof pickerSelect }>;

function pickerTemplate(row: PickerRow, session: SessionScope, translate: (key: string) => string) {
  const { id, name, description, variables } = localizeBuiltinTemplate(row, translate);
  const bodyHidden = !canReadTemplateBody(row, session);
  const showBody = row.isBuiltin || (sessionHasPermission(session, "command:read") && !bodyHidden);
  return { id, name, description, variables, ...(bodyHidden && { bodyHidden: true }), command: showBody ? row.command : "" };
}

export async function getDeploymentTemplate(id: string, session: SessionScope, translate: (key: string) => string) {
  const row = await prisma.commandTemplate.findFirst({
    where: { id, ...commandTemplateScopeWhere(session) },
    select: pickerSelect,
  });
  return row ? pickerTemplate(row, session, translate) : null;
}

const templateOrder = [{ isBuiltin: "desc" }, { name: "asc" }, { id: "asc" }] satisfies Prisma.CommandTemplateOrderByWithRelationInput[];
const templatePageSize = 200;

export async function listDeploymentTemplates(session: SessionScope) {
  await seedBuiltinTemplates();
  const where = commandTemplateScopeWhere(session);
  return prisma.commandTemplate.findMany({ where, orderBy: templateOrder, take: templatePageSize });
}

/** The first and subsequent launch-picker pages use the same scope, body policy and localized labels. */
export async function listDeploymentTemplatePage(session: SessionScope, translate: (key: string) => string, after?: string) {
  await seedBuiltinTemplates();
  const where = commandTemplateScopeWhere(session);
  if (after && !await prisma.commandTemplate.findFirst({ where: { ...where, id: after }, select: { id: true } })) {
    throw new ValidationError(apiCopy("apiCopy.alertIncident.invalidCursor"));
  }
  const rows = await prisma.commandTemplate.findMany({ where, orderBy: templateOrder, take: templatePageSize + 1,
    ...(after && { cursor: { id: after }, skip: 1 }),
    select: pickerSelect,
  });
  const templates = rows.slice(0, templatePageSize).map(row => pickerTemplate(row, session, translate));
  return { templates, nextCursor: rows.length > templatePageSize ? templates[templatePageSize - 1]!.id : null };
}
