import { ValidationError } from "@/lib/errors";
import { posixTemplateCommand, posixValueName, WINDOWS_LINE_LIMIT, windowsTemplateCommand, windowsValueReference } from "@/lib/command/template-command";
import { powerShellScript } from "@/lib/command/powershell-script";
import { t } from "@/lib/i18n/service-translations";

export type DeploymentShell = "posix" | "cmd" | "mixed";

/** Refuses one variable and says which and why: whoever launches typed it into a field of that name. */
function refuse(reason: "missing" | "nul" | "path" | "number" | "port" | "name" | "mixed", name: string): never {
  throw new ValidationError(t(`backend.deployment.variable.${reason}`, { name }), { variable: name });
}
function tooLong(): never {
  throw new ValidationError(t("backend.deployment.variable.tooLong"));
}

function validateValue(name: string, value: string, shell: DeploymentShell) {
  if (value.includes("\0")) refuse("nul", name);
  if (name === "project_dir") {
    const path = shell === "cmd" ? value.replaceAll("\\", "/") : value;
    const absolute = path.startsWith("/") || (shell === "cmd" && /^[A-Za-z]:\//.test(path));
    if (!absolute || path.split("/").includes("..") || /[\r\n]/.test(path)) refuse("path", name);
  }
  if (["days", "count", "port"].includes(name)) {
    const whole = /^\d+$/.test(value) && Number.isSafeInteger(Number(value));
    if (name === "port" ? !whole || Number(value) < 1 || Number(value) > 65535 : !whole) refuse(name === "port" ? "port" : "number", name);
  }
  if (["service", "container"].includes(name) && !/^[a-zA-Z0-9][a-zA-Z0-9_.@:-]*$/.test(value)) refuse("name", name);
}

/** Values travel in argv. Only parameter references are inserted into the shell program. */
export function renderDeploymentCommand(template: string, variables: Record<string, string>, shell: DeploymentShell = "posix") {
  if (!/\{\{\w+\}\}/.test(template)) return template;
  if (powerShellScript(template) !== null) throw new ValidationError(t("backend.deployment.variable.powershell"));
  if (shell !== "posix") return renderCmdOrMixed(template, variables, shell);
  const values: string[] = [];
  const params = new Map<string, string>();
  const prefix = posixValueName(template);
  function parameter(name: string) {
    if (!Object.hasOwn(variables, name)) refuse("missing", name);
    if (!params.has(name)) {
      validateValue(name, variables[name]!, shell);
      values.push(variables[name]!);
      params.set(name, "${" + prefix + values.length + "}");
    }
    return params.get(name)!;
  }
  // A quoted here-document deliberately disables shell expansion. Move a
  // data-only body to printf so multi-line values never become shell syntax.
  const program = template.replace(/\bcat\s+<<'([A-Za-z_]\w*)'\n\{\{(\w+)\}\}\n\1(?=\n|$)/g,
    (_, _delimiter: string, name: string) => "printf '%s\\n' \"" + parameter(name) + "\"");
  let quote = "";
  let comment = false;
  let wordStart = true;
  let body = "";
  for (const match of program.matchAll(/\\[\s\S]|['"]|\{\{(\w+)\}\}|[\s\S]/g)) {
    const token = match[0];
    if (comment || (!quote && wordStart && token === "#")) {
      body += token;
      comment = !token.endsWith("\n");
      wordStart = !comment;
      continue;
    }
    if (match[1]) {
      const arg = parameter(match[1]);
      body += quote === '"' ? arg : quote === "'" ? "'\"" + arg + "\"'" : '"' + arg + '"';
    } else {
      body += token;
      if (token === quote) quote = "";
      else if (!quote && (token === '"' || token === "'")) quote = token;
    }
    if (token !== "\\\n") wordStart = !quote && /^[ \t\n;&|()<>]$/.test(token);
  }
  const command = posixTemplateCommand(body, values, prefix);
  if (command.length > 10_000) tooLong();
  return command;
}

// Windows agents start cmd.exe. Delayed expansion inserts environment values after
// cmd has parsed redirects and separators.
function renderCmdOrMixed(template: string, variables: Record<string, string>, shell: "cmd" | "mixed") {
  let quoted = false;
  const args: string[] = [];
  const program = template.replace(/\^.|"|\{\{(\w+)\}\}/g, (token, name?: string) => {
    if (!name) {
      if (token === '"') quoted = !quoted;
      return token;
    }
    if (!Object.hasOwn(variables, name)) refuse("missing", name);
    const value = variables[name]!;
    validateValue(name, value, shell);
    let parameter: string;
    if (shell === "mixed") {
      // A shared approval stores one command for both interpreters. Only
      // literal characters with identical meaning can appear in both.
      if (!/^[A-Za-z0-9 _/@.,:+-]+$/.test(value)) refuse("mixed", name);
      parameter = value;
    } else {
      args.push(value);
      parameter = windowsValueReference(args.length);
    }
    return quoted ? parameter : '"' + parameter + '"';
  });
  if (shell === "mixed") {
    if (program.length > WINDOWS_LINE_LIMIT) tooLong();
    return program;
  }
  const command = windowsTemplateCommand(program, args);
  if (command.length > WINDOWS_LINE_LIMIT) tooLong();
  return command;
}
