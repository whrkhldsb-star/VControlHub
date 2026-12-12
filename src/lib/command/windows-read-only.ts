const WINDOWS_PWSH_WRAPPER_RE =
  /^(?:(?:powershell|pwsh)(?:\.exe)?\s+(?:-(?:NoProfile|NonInteractive|NoLogo|Command|c)\s+)*)/i;

const WINDOWS_SAFE_CMDLET_RE =
  /^Get-(?:Service|Process|ChildItem|Content|Date|ComputerInfo|Volume|Disk|NetIPAddress|NetTCPConnection|EventLog|WinEvent|CimInstance|WmiObject)(?:\s|$)/i;

const WINDOWS_SAFE_SIMPLE_READ_RE = /^(?:whoami|dir|type)(?:\.exe)?(?:\s|$)/i;
const WINDOWS_NOARG_READ_RE = /^(?:hostname|ver)(?:\.exe)?(?:\s+\/\?)?\s*$/i;
const WINDOWS_SYSTEMINFO_RE = /^systeminfo(?:\.exe)?(?:\s+(.*))?$/i;
const WINDOWS_TASKLIST_RE = /^tasklist(?:\.exe)?(?:\s+(.*))?$/i;
const WINDOWS_IPCONFIG_RE = /^ipconfig(?:\.exe)?(?:\s+(.*))?$/i;
const WINDOWS_SAFE_FORMATS = new Set(["table", "list", "csv"]);

/** Tokenize simple Windows CLI arguments; rejects cmd escapes (`^`) or unmatched quotes. */
function tokenizeSimpleWindowsArgs(rawArgs: string): Array<{ value: string; quoted: boolean }> | null {
  const args = rawArgs.trim();
  if (!args) return [];
  if (args.includes("^")) return null;
  const out: Array<{ value: string; quoted: boolean }> = [];
  let i = 0;
  while (i < args.length) {
    while (i < args.length && /\s/.test(args[i]!)) i += 1;
    if (i >= args.length) break;
    const ch = args[i]!;
    if (ch === '"' || ch === "'") {
      const close = args.indexOf(ch, i + 1);
      if (close === -1) return null;
      const val = args.slice(i + 1, close);
      i = close + 1;
      if (i < args.length && !/\s/.test(args[i]!)) return null;
      out.push({ value: val, quoted: true });
    } else {
      let end = i;
      while (end < args.length && !/\s/.test(args[end]!)) {
        if (args[end] === '"' || args[end] === "'") return null;
        end += 1;
      }
      out.push({ value: args.slice(i, end), quoted: false });
      i = end;
    }
  }
  return out;
}

function isSafeWindowsIpconfigArgs(rawArgs: string): boolean {
  const tokens = tokenizeSimpleWindowsArgs(rawArgs);
  if (!tokens) return false;
  for (let i = 0; i < tokens.length; i++) {
    const { value, quoted } = tokens[i]!;
    if (quoted) return false;
    const token = value.toLowerCase();
    if (token === "/all" || token === "/allcompartments" || token === "/displaydns" || token === "/?") {
      continue;
    }
    if ((token === "/showclassid" || token === "/showclassid6") && i + 1 < tokens.length) {
      const adapter = tokens[i + 1]!.value;
      if (adapter && !adapter.startsWith("/") && !adapter.startsWith("-")) {
        i += 1;
        continue;
      }
    }
    return false;
  }
  return true;
}

function isSafeWindowsSysteminfoArgs(rawArgs: string): boolean {
  const tokens = tokenizeSimpleWindowsArgs(rawArgs);
  if (!tokens) return false;
  for (let i = 0; i < tokens.length; i++) {
    const { value, quoted } = tokens[i]!;
    if (quoted) return false;
    const token = value.toLowerCase();
    if (token === "/nh" || token === "-nh" || token === "/?") continue;
    if ((token === "/fo" || token === "-fo") && i + 1 < tokens.length) {
      const fmt = tokens[i + 1]!;
      if (!fmt.quoted && WINDOWS_SAFE_FORMATS.has(fmt.value.toLowerCase())) {
        i += 1;
        continue;
      }
    }
    return false;
  }
  return true;
}

function isSafeWindowsTasklistArgs(rawArgs: string): boolean {
  const tokens = tokenizeSimpleWindowsArgs(rawArgs);
  if (!tokens) return false;
  for (let i = 0; i < tokens.length; i++) {
    const { value, quoted } = tokens[i]!;
    if (quoted) return false;
    const token = value.toLowerCase();
    if (
      token === "/svc" || token === "-svc" ||
      token === "/apps" || token === "-apps" ||
      token === "/v" || token === "-v" ||
      token === "/nh" || token === "-nh" ||
      token === "/?"
    ) {
      continue;
    }
    if (token === "/m" || token === "-m") {
      if (i + 1 < tokens.length) {
        const next = tokens[i + 1]!;
        if (!next.quoted && !next.value.startsWith("/") && !next.value.startsWith("-")) {
          i += 1;
        }
      }
      continue;
    }
    if ((token === "/fo" || token === "-fo") && i + 1 < tokens.length) {
      const fmt = tokens[i + 1]!;
      if (!fmt.quoted && WINDOWS_SAFE_FORMATS.has(fmt.value.toLowerCase())) {
        i += 1;
        continue;
      }
    }
    if ((token === "/fi" || token === "-fi") && i + 1 < tokens.length) {
      const filter = tokens[i + 1]!.value.trim();
      if (filter && !filter.startsWith("/") && !filter.startsWith("-")) {
        i += 1;
        continue;
      }
    }
    return false;
  }
  return true;
}

export function isSafeWindowsReadOnlyCommand(command: string): boolean {
  const body = command.trim().replace(WINDOWS_PWSH_WRAPPER_RE, "").trim();
  if (!body) return false;
  if (WINDOWS_SAFE_CMDLET_RE.test(body)) return true;
  if (WINDOWS_SAFE_SIMPLE_READ_RE.test(body)) return true;
  if (WINDOWS_NOARG_READ_RE.test(body)) return true;
  const ipconfig = WINDOWS_IPCONFIG_RE.exec(body);
  if (ipconfig) return isSafeWindowsIpconfigArgs(ipconfig[1] ?? "");
  const sysinfo = WINDOWS_SYSTEMINFO_RE.exec(body);
  if (sysinfo) return isSafeWindowsSysteminfoArgs(sysinfo[1] ?? "");
  const tasklist = WINDOWS_TASKLIST_RE.exec(body);
  if (tasklist) return isSafeWindowsTasklistArgs(tasklist[1] ?? "");
  return false;
}

export function hasWindowsChainOrPipe(command: string): boolean {
  const afterPwshFlags = command.replace(
    /^(?:powershell|pwsh)(?:\.exe)?\s+(?:-(?:NoProfile|NonInteractive|NoLogo|Command|c)\s+)*/i,
    "",
  );
  return (
    /[|&;<>`(){}$@\r\n\u2013\u2014\u2015]/.test(command) ||
    /\\\\|(?:^|[\s"'=])\/\//.test(command) ||
    /::/.test(command) ||
    // Block PowerShell parameter abbreviations/aliases for -Wait and -ComputerName
    // (including Unicode dashes U+2013/U+2014/U+2015 that PowerShell accepts as `-`).
    /(?:^|\s)[-\u2013\u2014\u2015](?:w|wa|wai|wait|cn|c|co|com|comp|compu|comput|compute|computer|computern|computerna|computernam|computername|servername)\b/i.test(afterPwshFlags) ||
    /\b(?:iex|Invoke-Expression|Invoke-Command|Start-Process|icm|saps)\b/i.test(command)
  );
}
