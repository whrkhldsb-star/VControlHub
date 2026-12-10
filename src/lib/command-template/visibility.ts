import { sessionHasPermission } from "@/lib/auth/authorization";
import type { Permission, RoleKey } from "@/lib/auth/rbac";
import { canReadCommandBody } from "@/lib/command/visibility";

export type TemplateViewer = { userId: string; roles: RoleKey[]; permissions?: Permission[] };

/**
 * Built-in templates are public defaults. Any other template's command and rollback command belong to its author:
 * only the author or a command approver reads them (the same rule as command requests and deployment snapshots).
 */
export function canReadTemplateBody(
	template: { isBuiltin?: boolean | null; createdById?: string | null },
	viewer: TemplateViewer,
): boolean {
	if (template.isBuiltin) return true;
	return canReadCommandBody(viewer.userId, template.createdById ?? null, sessionHasPermission(viewer, "command:approve"));
}

/** Blank the command bodies of a template the viewer may not read. */
export function redactTemplateBody<T extends { isBuiltin?: boolean | null; createdById?: string | null; command: string; rollbackCommand: string | null }>(
	template: T,
	viewer: TemplateViewer,
): T {
	return canReadTemplateBody(template, viewer) ? template : { ...template, command: "", rollbackCommand: null };
}

export type TemplateActor = {
	userId?: string | null;
	/** Admin / role:manage may mutate any non-builtin template. */
	canManageAll?: boolean;
};

/**
 * Who may change or delete other people's templates: a platform administrator (role:manage), or whoever governs
 * deployments and approves commands inside the active customer (customer_admin). updateTemplate/deleteTemplate stay
 * scoped by commandTemplateScopeWhere, so this never reaches another customer's rows (R14 D5-05).
 */
export function templateActorFor(session: TemplateViewer): TemplateActor {
	return {
		userId: session.userId,
		canManageAll: sessionHasPermission(session, "role:manage")
			|| (sessionHasPermission(session, "deploy:manage") && sessionHasPermission(session, "command:approve")),
	};
}

/**
 * Whether the actor may change a template: never a built-in one; any other for a manager; otherwise only the
 * author's own (a row without an author is the managers' to change).
 */
export function canMutateTemplate(template: { isBuiltin?: boolean | null; createdById?: string | null }, actor?: TemplateActor): boolean {
	if (template.isBuiltin) return false;
	if (actor?.canManageAll) return true;
	return Boolean(template.createdById && actor?.userId && template.createdById === actor.userId);
}

type TemplateRow = {
	id: string;
	name: string;
	description: string | null;
	command: string;
	rollbackCommand: string | null;
	variables: string[];
	tags: string[];
	isBuiltin: boolean;
	createdById?: string | null;
	createdAt: Date;
	creator?: { username: string; displayName: string | null } | null;
};

/**
 * A template as the templates page and its API hand it to a reader. `bodyHidden`: the command was withheld from
 * this reader (it is another author's), so an empty command is not mistaken for a template without one.
 * `canEdit`: the server would accept this reader's change or deletion, so the page offers neither where it would not.
 */
export function serializeTemplateForViewer(row: TemplateRow, viewer: TemplateViewer, actor: TemplateActor = templateActorFor(viewer)) {
	const bodyHidden = !canReadTemplateBody(row, viewer);
	const visible = bodyHidden ? { ...row, command: "", rollbackCommand: null } : row;
	return {
		id: visible.id, name: visible.name, description: visible.description,
		command: visible.command, rollbackCommand: visible.rollbackCommand, variables: visible.variables, tags: visible.tags,
		isBuiltin: visible.isBuiltin,
		createdAt: visible.createdAt.toISOString(),
		creator: visible.creator ? { username: visible.creator.username, displayName: visible.creator.displayName } : null,
		bodyHidden,
		canEdit: sessionHasPermission(viewer, "command:create") && canMutateTemplate(row, actor),
	};
}

export type SerializedTemplate = ReturnType<typeof serializeTemplateForViewer>;
