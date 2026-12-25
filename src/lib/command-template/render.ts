/**
 * Template text helpers with no server dependency: the service saves and runs templates with them, and the
 * deploy panel shows the command it is about to send.
 */

/* ── Extract variables from command ───────────────────────── */

export function extractVariables(command: string): string[] {
  const matches = command.match(/\{\{(\w+)\}\}/g);
  if (!matches) return [];
  return [...new Set(matches.map((m) => m.replace(/\{\{|\}\}/g, "")))];
}

export function extractTemplateVariables(command: string, rollbackCommand?: string | null): string[] {
  return [...new Set([...extractVariables(command), ...extractVariables(rollbackCommand || "")])];
}

/* ── Render command with variables ────────────────────────── */

/**
 * Fill `{{name}}` placeholders with the values as literal text, in one pass.
 * A replacement string reads `$$`, `$&` and `$'` as patterns (a value
 * "pa$$word" rendered "pa$word"), and replacing one variable after another
 * expanded placeholders that a value itself contained.
 */
export function renderCommand(template: string, vars: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (placeholder, name: string) =>
    Object.prototype.hasOwnProperty.call(vars, name) ? vars[name]! : placeholder);
}

/** The command as far as its form is filled in: a value not typed yet leaves its `{{name}}` standing. */
export function previewCommand(template: string, vars: Record<string, string>): string {
  return renderCommand(template, Object.fromEntries(Object.entries(vars).filter(([, value]) => value)));
}
