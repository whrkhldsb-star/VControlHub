import { prisma } from "@/lib/db";
import { acquireAdvisoryLock } from "@/lib/concurrency/advisory-lock";
import { BusinessError, ForbiddenError, NotFoundError } from "@/lib/errors";
import { t } from "@/lib/i18n/service-translations";
import { type TeamSession, seesAllCustomers } from "@/lib/auth/team-scope";
import { TEMPLATE_LIST_LIMIT, TEMPLATE_LIST_MAX_OFFSET } from "./list-limits";
import { extractTemplateVariables } from "./render";
import { canMutateTemplate, type TemplateActor } from "./visibility";

// The text helpers live in ./render (the browser renders the deploy preview with them); exported here as well.
export { extractTemplateVariables, extractVariables, renderCommand } from "./render";
export type { TemplateActor } from "./visibility";

/* ── Types ────────────────────────────────────────────────── */

export type CreateTemplateInput = {
  name: string;
  description?: string;
  command: string;
  rollbackCommand?: string | null;
  variables?: string[];
  tags?: string[];
  createdById?: string;
  teamId?: string | null;
};

export type UpdateTemplateInput = Partial<CreateTemplateInput>;

/* ── Built-in templates ───────────────────────────────────── */

export const BUILTIN_TEMPLATES: CreateTemplateInput[] = [
  { name: "Nginx Restart", command: "systemctl restart nginx", tags: ["web", "nginx"], description: "Gracefully restart Nginx service (systemd)" },
  { name: "Nginx Config Test", command: "nginx -t", tags: ["web", "nginx"], description: "Test Nginx configuration file syntax" },
  { name: "Docker Prune Unused Resources", command: "docker system prune -af", tags: ["docker", "cleanup"], description: "Remove all unused containers, networks, images" },
  { name: "Docker Compose Pull & Update", command: "cd {{project_dir}} && docker compose pull && docker compose up -d", tags: ["docker"], description: "Pull latest images and restart containers", variables: ["project_dir"] },
  { name: "Disk Usage Top 10", command: "du -ah / 2>/dev/null | sort -rh | head -10", tags: ["disk", "debug"], description: "Show the 10 largest directories/files by disk usage" },
  { name: "Clean Log Files", command: "find /var/log -name '*.log' -mtime +{{days}} -delete", tags: ["cleanup", "log"], description: "Clean old logs older than the specified number of days", variables: ["days"] },
  { name: "SSL Certificate Renewal", command: "certbot renew --quiet", tags: ["ssl", "certbot"], description: "Automatically renew Let's Encrypt certificates" },
  { name: "System Update", command: "apt update && apt upgrade -y", tags: ["system", "update", "debian"], description: "Update all system packages (Debian/Ubuntu apt)" },
  { name: "Check Port Listening", command: "ss -tlnp | grep :{{port}}", tags: ["network", "debug"], description: "Check if the specified port is listening", variables: ["port"] },
  { name: "Check Process Memory Usage", command: "ps aux --sort=-%mem | head -{{count}}", tags: ["process", "debug"], description: "Show processes with the highest memory usage", variables: ["count"] },
  { name: "Firewall Allow Port", command: "ufw allow {{port}}/tcp && ufw reload", tags: ["firewall", "ufw"], description: "UFW allow specified TCP port", variables: ["port"] },
  { name: "Check Service Status", command: "systemctl status {{service}}", tags: ["system", "service", "systemd"], description: "Check systemd service status", variables: ["service"] },
  { name: "Install SSH Public Key", command: "public_key=$(cat <<'VCONTROLHUB_PUBLIC_KEY'\n{{public_key}}\nVCONTROLHUB_PUBLIC_KEY\n) && install -d -m 700 \"$HOME/.ssh\" && touch \"$HOME/.ssh/authorized_keys\" && chmod 600 \"$HOME/.ssh/authorized_keys\" && (grep -qxF -- \"$public_key\" \"$HOME/.ssh/authorized_keys\" || printf '%s\\n' \"$public_key\" >> \"$HOME/.ssh/authorized_keys\")", tags: ["ssh", "access", "security"], description: "Idempotently add an SSH public key for the connected user", variables: ["public_key"] },
  { name: "List Failed Services", command: "systemctl --failed --no-pager", tags: ["system", "service", "debug"], description: "List failed systemd units without changing server state" },
  { name: "Recent System Errors", command: "journalctl -p err -n {{count}} --no-pager", tags: ["system", "log", "debug"], description: "Read recent error-level system journal entries", variables: ["count"] },
  { name: "Nginx Graceful Reload", command: "nginx -t && systemctl reload nginx", tags: ["web", "nginx"], description: "Validate configuration and gracefully reload Nginx" },
  { name: "Restart Docker Container", command: "docker restart {{container}}", tags: ["docker", "service"], description: "Restart a named Docker container", variables: ["container"] },
];

/* ── Seed built-in templates ──────────────────────────────── */

export async function seedBuiltinTemplates() {
  // Serialize multi-instance cold start / concurrent listTemplates so we do not
  // insert duplicate builtin rows (no @@unique on name+isBuiltin).
  const release = await acquireAdvisoryLock("command-template-seed", "builtin");
  try {
    const existingCount = await prisma.commandTemplate.count({ where: { isBuiltin: true } });
    if (existingCount >= BUILTIN_TEMPLATES.length) return;
    const existing = existingCount === 0 ? [] : await prisma.commandTemplate.findMany({
      where: { isBuiltin: true, name: { in: BUILTIN_TEMPLATES.map((template) => template.name) } },
      select: { name: true },
    });
    const existingNames = new Set(existing.map((template) => template.name));
    const missing = BUILTIN_TEMPLATES.filter((template) => !existingNames.has(template.name));
    if (missing.length === 0) return;

    // Single createMany; skipDuplicates softens races if unique is added later.
    await prisma.commandTemplate.createMany({
      data: missing.map((tmpl) => ({
        name: tmpl.name,
        description: tmpl.description ?? null,
        command: tmpl.command,
        rollbackCommand: tmpl.rollbackCommand ?? null,
        variables: tmpl.variables ?? extractTemplateVariables(tmpl.command, tmpl.rollbackCommand),
        tags: tmpl.tags ?? [],
        isBuiltin: true,
      })),
      skipDuplicates: true,
    });
  } finally {
    await release();
  }
}

/* ── CRUD ─────────────────────────────────────────────────── */

export function commandTemplateScopeWhere(session: TeamSession) {
  if (seesAllCustomers(session)) return { OR: [{ isBuiltin: true }, { team: { isNot: { deletedAt: { not: null } } } }] };
  return session.currentTeamId
    ? { OR: [{ isBuiltin: true }, { teamId: session.currentTeamId, team: { deletedAt: null } }] }
    : { isBuiltin: true };
}

export async function listTemplates(limit = 200, session: TeamSession, offset = 0) {
  await seedBuiltinTemplates();
  const where = commandTemplateScopeWhere(session);
  return prisma.commandTemplate.findMany({
    ...(Object.keys(where).length > 0 ? { where } : {}),
    // The id settles equal names, so that one page ends where the next one starts.
    orderBy: [{ isBuiltin: "desc" }, { name: "asc" }, { id: "asc" }],
    ...(offset > 0 ? { skip: offset } : {}),
    take: limit,
    include: { creator: { select: { username: true, displayName: true } } },
  });
}

export { TEMPLATE_LIST_LIMIT, TEMPLATE_LIST_MAX_OFFSET };

/**
 * One page of the templates list (`offset` templates in), whether more follow, and how many there are in all. The
 * page listed the first 200 with no word that others existed, and a template past them could not be reached: it
 * says how many it shows of how many, and loads the next page on request.
 */
export async function listTemplatePage(session: TeamSession, limit = TEMPLATE_LIST_LIMIT, offset = 0) {
  const start = Math.min(Math.max(0, Math.trunc(offset)), TEMPLATE_LIST_MAX_OFFSET);
  const rows = await listTemplates(limit + 1, session, start);
  const where = commandTemplateScopeWhere(session);
  const total = await prisma.commandTemplate.count(Object.keys(where).length > 0 ? { where } : undefined);
  return { rows: rows.slice(0, limit), truncated: rows.length > limit, limit, offset: start, total: Math.max(total, start + Math.min(rows.length, limit)) };
}

export async function createTemplate(input: CreateTemplateInput) {
  const createdById = input.createdById?.trim() || null;
  return prisma.commandTemplate.create({
    data: {
      name: input.name,
      description: input.description ?? null,
      command: input.command,
      rollbackCommand: input.rollbackCommand?.trim() || null,
      variables: input.variables ?? extractTemplateVariables(input.command, input.rollbackCommand),
      tags: input.tags ?? [],
      isBuiltin: false,
      // Blank strings are not real owners — normalize to null so assertCanMutateTemplate treats as legacy.
      createdById,
      teamId: input.teamId ?? null,
    },
  });
}

function assertCanMutateTemplate(
  existing: { isBuiltin: boolean; createdById: string | null },
  actor?: TemplateActor,
) {
  if (existing.isBuiltin) {
    throw new BusinessError(t("backend.command-template.builtInCommandTemplatesCannotBeModified"));
  }
  // The same rule the list uses to offer Edit and Delete (visibility.canMutateTemplate).
  if (canMutateTemplate(existing, actor)) return;
  throw new ForbiddenError(t("backend.command-template.noPermissionToModifyOthersCommandTemplates"));
}

export async function updateTemplate(id: string, input: UpdateTemplateInput, actor: TemplateActor | undefined, session: TeamSession) {
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM command_templates WHERE id = ${id} FOR NO KEY UPDATE`;
    const select = { id: true, isBuiltin: true, command: true, rollbackCommand: true, createdById: true } as const;
    const existingRow = await tx.commandTemplate.findFirst({ where: { id, ...commandTemplateScopeWhere(session) }, select });
    if (!existingRow) {
      throw new NotFoundError(t("backend.command-template.commandTemplateNotFound"));
    }
    if (existingRow.isBuiltin) {
      throw new BusinessError(t("backend.command-template.builtInCommandTemplatesCannotBeModified"));
    }
    assertCanMutateTemplate(existingRow, actor);

    const data: Record<string, unknown> = {};
    if (input.name !== undefined) data.name = input.name;
    if (input.description !== undefined) data.description = input.description;
    if (input.command !== undefined || input.rollbackCommand !== undefined) {
      const command = input.command ?? existingRow.command ?? "";
      const rollbackCommand =
        input.rollbackCommand !== undefined ? input.rollbackCommand : existingRow.rollbackCommand;
      if (input.command !== undefined) data.command = input.command;
      if (input.rollbackCommand !== undefined) data.rollbackCommand = input.rollbackCommand?.trim() || null;
      data.variables = extractTemplateVariables(command, rollbackCommand);
    }
    if (input.variables !== undefined) data.variables = input.variables;
    if (input.tags !== undefined) data.tags = input.tags;
    const updated = await tx.commandTemplate.updateMany({
      where: { id, ...commandTemplateScopeWhere(session) },
      data,
    });
    if (updated.count === 0) {
      throw new NotFoundError(t("backend.command-template.commandTemplateNotFound"));
    }
    return tx.commandTemplate.findUniqueOrThrow({ where: { id } });
  });
}

export async function deleteTemplate(id: string, actor: TemplateActor | undefined, session: TeamSession) {
  return prisma.$transaction(async (tx) => {
    // A deployment insert takes a foreign-key KEY SHARE lock on this template. Hold the conflicting
    // row lock through the reference count and deletion, so a new run cannot be cascaded away.
    await tx.$queryRaw`SELECT id FROM command_templates WHERE id = ${id} FOR UPDATE`;
    const select = { id: true, name: true, isBuiltin: true, tags: true, variables: true, createdById: true } as const;
    const existingRow = await tx.commandTemplate.findFirst({ where: { id, ...commandTemplateScopeWhere(session) }, select });
    if (!existingRow) {
      throw new NotFoundError(t("backend.command-template.commandTemplateNotFound"));
    }
    if (existingRow.isBuiltin) {
      throw new BusinessError(t("backend.command-template.builtInCommandTemplatesCannotBeDeleted"));
    }
    assertCanMutateTemplate(existingRow, actor);
    // Deployment runs cascade with their template: deleting it erased their
    // history, and with it the snapshot a rollback starts from (even for a
    // deployment still awaiting approval, whose command then ran unrecorded).
    const deployments = await tx.deploymentRun.count({ where: { templateId: id } });
    if (deployments > 0) {
      throw new BusinessError(t("backend.command-template.templateHasDeployments", { count: deployments }));
    }
    const deleted = await tx.commandTemplate.deleteMany({
      where: { id, ...commandTemplateScopeWhere(session) },
    });
    if (deleted.count === 0) {
      throw new NotFoundError(t("backend.command-template.commandTemplateNotFound"));
    }
    return existingRow;
  }, { isolationLevel: "ReadCommitted" });
}
