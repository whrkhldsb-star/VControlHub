/**
 * OS Dialect Abstraction Layer
 *
 * VControlHub 纳管的 VPS 节点可能运行不同的 Linux 发行版。
 * 原始代码假设所有 VPS 都是 Debian/Ubuntu 系（apt + systemd），
 * 本模块提供 OS 方言抽象，让上层代码通过统一接口操作不同发行版。
 *
 * 核心抽象：
 * - packageManager:  apt | dnf | yum | apk | pacman | zypper
 * - serviceManager:   systemd | openrc | sysvinit
 * - 已预设 6 大主流发行版族的方言配置
 *
 * 探测流程：SSH exec `cat /etc/os-release` → parse → 匹配预设 → 缓存到 Server.osDialect
 */

import { ValidationError } from "@/lib/errors";
import { shellQuote } from "@/lib/shell-quote";
import { t } from "@/lib/i18n/service-translations";
import type { SshConnectionParams } from "./client";
import { execRemoteCommand } from "./client";

/* ── Types ────────────────────────────────────────────────── */

/** 包管理器类型 */
export type PackageManager = "apt" | "dnf" | "yum" | "apk" | "pacman" | "zypper";

/** 服务管理器类型 */
export type ServiceManager = "systemd" | "openrc" | "sysvinit";

/** OS 方言配置 — 描述某个 VPS 的 OS 特征 */
export interface OsDialect {
  /** 包管理器 */
  packageManager: PackageManager;
  /** 服务管理器 */
  serviceManager: ServiceManager;
  /** 发行版名称，如 "Ubuntu 22.04 LTS" */
  distroName: string;
  /** 发行版族，如 "debian", "rhel", "alpine", "arch", "suse" */
  distroFamily: string;
  /** 默认 shell */
  defaultShell: string;
  /** sudo 模式 — 是否需要 -n 标志（non-interactive） */
  sudoPattern: string;
  /** 常见配置文件路径 */
  configPaths: {
    nginx: string;
    sshd: string;
    fail2ban: string;
    docker: string;
  };
  /** 探测时间戳 (ISO string)，null 表示未探测 */
  detectedAt: string | null;
}

/** /etc/os-release 解析结果 */
export interface OsReleaseInfo {
  id: string;
  idLike: string;
  name: string;
  version: string;
  /** VERSION_ID: the bare release number, e.g. "7", "9.4", "2023". */
  versionId: string;
  versionCodename: string;
  prettyName: string;
}

/* ── Presets ──────────────────────────────────────────────── */

/** Debian/Ubuntu 系预设 */
const DEBIAN_PRESET: Omit<OsDialect, "distroName" | "detectedAt"> = {
  packageManager: "apt",
  serviceManager: "systemd",
  distroFamily: "debian",
  defaultShell: "/bin/bash",
  sudoPattern: "sudo -n",
  configPaths: {
    nginx: "/etc/nginx/nginx.conf",
    sshd: "/etc/ssh/sshd_config",
    fail2ban: "/etc/fail2ban/jail.local",
    docker: "/etc/docker/daemon.json",
  },
};

/** RHEL/CentOS/Rocky/Alma/Fedora 系预设 */
const RHEL_PRESET: Omit<OsDialect, "distroName" | "detectedAt"> = {
  packageManager: "dnf",
  serviceManager: "systemd",
  distroFamily: "rhel",
  defaultShell: "/bin/bash",
  sudoPattern: "sudo -n",
  configPaths: {
    nginx: "/etc/nginx/nginx.conf",
    sshd: "/etc/ssh/sshd_config",
    fail2ban: "/etc/fail2ban/jail.local",
    docker: "/etc/docker/daemon.json",
  },
};

/** Alpine Linux 预设 */
const ALPINE_PRESET: Omit<OsDialect, "distroName" | "detectedAt"> = {
  packageManager: "apk",
  serviceManager: "openrc",
  distroFamily: "alpine",
  defaultShell: "/bin/ash",
  sudoPattern: "sudo -n",
  configPaths: {
    nginx: "/etc/nginx/nginx.conf",
    sshd: "/etc/ssh/sshd_config",
    fail2ban: "/etc/fail2ban/jail.local",
    docker: "/etc/docker/daemon.json",
  },
};

/** Arch Linux 预设 */
const ARCH_PRESET: Omit<OsDialect, "distroName" | "detectedAt"> = {
  packageManager: "pacman",
  serviceManager: "systemd",
  distroFamily: "arch",
  defaultShell: "/bin/bash",
  sudoPattern: "sudo -n",
  configPaths: {
    nginx: "/etc/nginx/nginx.conf",
    sshd: "/etc/ssh/sshd_config",
    fail2ban: "/etc/fail2ban/jail.local",
    docker: "/etc/docker/daemon.json",
  },
};

/** openSUSE/SLES 预设 */
const SUSE_PRESET: Omit<OsDialect, "distroName" | "detectedAt"> = {
  packageManager: "zypper",
  serviceManager: "systemd",
  distroFamily: "suse",
  defaultShell: "/bin/bash",
  sudoPattern: "sudo -n",
  configPaths: {
    nginx: "/etc/nginx/nginx.conf",
    sshd: "/etc/ssh/sshd_config",
    fail2ban: "/etc/fail2ban/jail.local",
    docker: "/etc/docker/daemon.json",
  },
};

/** 默认方言（Debian/Ubuntu，向后兼容） */
export const DEFAULT_DIALECT: OsDialect = {
  ...DEBIAN_PRESET,
  distroName: "Unknown (default: Debian)",
  detectedAt: null,
};

/* ── Parsing ──────────────────────────────────────────────── */

/**
 * 解析 /etc/os-release 文本内容为结构化信息。
 *
 * /etc/os-release 格式示例：
 *   NAME="Ubuntu"
 *   VERSION="22.04 LTS"
 *   ID=ubuntu
 *   ID_LIKE=debian
 *   PRETTY_NAME="Ubuntu 22.04 LTS"
 */
export function parseOsRelease(raw: string): OsReleaseInfo {
  const lines = raw.split("\n");
  const kv: Record<string, string> = {};

  for (const line of lines) {
    const match = line.match(/^([A-Z_]+)=(?:"([^"]*)"|(.+))$/);
    if (match && match[1]) {
      const key = match[1];
      const value = match[2] ?? match[3] ?? "";
      kv[key] = value;
    }
  }

  return {
    id: (kv.ID ?? "").toLowerCase(),
    idLike: (kv.ID_LIKE ?? "").toLowerCase(),
    name: kv.NAME ?? "",
    version: kv.VERSION ?? "",
    versionId: kv.VERSION_ID ?? "",
    versionCodename: kv.VERSION_CODENAME ?? "",
    prettyName: kv.PRETTY_NAME ?? "",
  };
}

/**
 * dnf arrived with release 8 of RHEL, CentOS and Oracle Linux; 7 and older
 * have yum only. Amazon Linux 1 (2018.03) and 2 use yum, 2023 and later dnf.
 * An unreadable release number keeps dnf, as for every current release.
 */
function rhelFamilyPackageManager(id: string, info: OsReleaseInfo): PackageManager {
  const major = Number.parseInt(info.versionId || info.version, 10);
  if (!Number.isFinite(major)) return "dnf";
  if (id === "amzn") return major >= 2022 ? "dnf" : "yum";
  if (id === "rhel" || id === "centos" || id === "ol") return major < 8 ? "yum" : "dnf";
  return "dnf";
}

/**
 * 根据 /etc/os-release 解析结果匹配方言预设。
 *
 * 匹配逻辑：先看 ID，再看 ID_LIKE，最后 fallback 到 Debian 默认。
 */
export function dialectFromOsRelease(info: OsReleaseInfo): OsDialect {
  const id = info.id;
  const idLike = info.idLike;

  // 直接匹配
  if (id === "ubuntu" || id === "debian" || id === "linuxmint" || id === "raspbian") {
    return { ...DEBIAN_PRESET, distroName: info.prettyName || info.name, detectedAt: null };
  }
  if (id === "rhel" || id === "centos" || id === "rocky" || id === "almalinux" || id === "fedora" || id === "ol" || id === "amzn") {
    return { ...RHEL_PRESET, packageManager: rhelFamilyPackageManager(id, info), distroName: info.prettyName || info.name, detectedAt: null };
  }
  if (id === "alpine") {
    return { ...ALPINE_PRESET, distroName: info.prettyName || info.name, detectedAt: null };
  }
  if (id === "arch" || id === "manjaro" || id === "endeavouros" || id === "garuda") {
    return { ...ARCH_PRESET, distroName: info.prettyName || info.name, detectedAt: null };
  }
  if (id === "opensuse" || id === "opensuse-leap" || id === "opensuse-tumbleweed" || id === "sles" || id === "suse") {
    return { ...SUSE_PRESET, distroName: info.prettyName || info.name, detectedAt: null };
  }

  // ID_LIKE 匹配 (debian-like, rhel-fedora-like 等)
  if (idLike.includes("debian") || idLike.includes("ubuntu")) {
    return { ...DEBIAN_PRESET, distroName: info.prettyName || info.name, detectedAt: null };
  }
  if (idLike.includes("rhel") || idLike.includes("fedora") || idLike.includes("centos")) {
    return { ...RHEL_PRESET, distroName: info.prettyName || info.name, detectedAt: null };
  }
  if (idLike.includes("suse")) {
    return { ...SUSE_PRESET, distroName: info.prettyName || info.name, detectedAt: null };
  }
  if (idLike.includes("arch")) {
    return { ...ARCH_PRESET, distroName: info.prettyName || info.name, detectedAt: null };
  }

  // Fallback: Debian 默认（向后兼容）
  return { ...DEBIAN_PRESET, distroName: info.prettyName || info.name || "Unknown", detectedAt: null };
}

/* ── Detection ────────────────────────────────────────────── */

/**
 * 通过 SSH 连接到远端 VPS 并探测其 OS 方言。
 *
 * 探测命令：`cat /etc/os-release 2>/dev/null || uname -a`
 * 如果 /etc/os-release 不存在（极老系统），fallback 到 uname。
 *
 * @returns 探测到的 OsDialect，传输失败或没有远端结果时抛错
 */
export async function detectOsDialect(sshParams: SshConnectionParams): Promise<OsDialect> {
  const { stdout, exitCode } = await execRemoteCommand({
    ...sshParams,
    command: "cat /etc/os-release 2>/dev/null",
    timeout: 10_000,
  });

  if (exitCode === 0 && stdout.trim()) {
    const info = parseOsRelease(stdout);
    const dialect = dialectFromOsRelease(info);
    return { ...dialect, detectedAt: new Date().toISOString() };
  }

  // Fallback: 极老系统没有 /etc/os-release，用 uname 粗猜
  const { stdout: unameOut, exitCode: unameExit } = await execRemoteCommand({
    ...sshParams,
    command: "uname -a",
    timeout: 10_000,
  });

  if (unameExit !== 0 || !unameOut.trim()) throw new Error("OS probe returned no remote result");
  if (unameOut.toLowerCase().includes("alpine")) {
    return { ...ALPINE_PRESET, distroName: "Alpine (uname fallback)", detectedAt: new Date().toISOString() };
  }
  if (unameOut.toLowerCase().includes("centos") || unameOut.toLowerCase().includes("rhel")) {
    return { ...RHEL_PRESET, distroName: "RHEL/CentOS (uname fallback)", detectedAt: new Date().toISOString() };
  }

  return { ...DEFAULT_DIALECT, distroName: "Unknown (uname fallback)", detectedAt: new Date().toISOString() };
}

/* ── Command Builders ─────────────────────────────────────── */

/**
 * A service name a command may carry: letters, digits, `.`, `_`, `@`, `:`, `-` and systemd's `\xNN` escapes
 * (`systemd-fsck@dev-disk-by\x2duuid-….service`), at most 255 characters. Never an option (`-x`) or a glob.
 */
export function isServiceUnitName(unit: string): boolean {
  return unit.length <= 255 && /^(?:[A-Za-z0-9._@]|\\x[0-9a-f]{2})(?:[A-Za-z0-9._@:-]|\\x[0-9a-f]{2})*$/.test(unit);
}

/**
 * 生成服务管理器命令。
 *
 * @param manager  服务管理器类型
 * @param action   操作类型: status | reload | restart | start | stop | enable | disable
 * @param unit     服务单元名（已过 sanitize）
 * @param sudoPattern sudo 前缀，如 "sudo -n"
 * @returns 完整的 shell 命令字符串
 */
export function serviceCommand(
  manager: ServiceManager,
  action: "status" | "reload" | "restart" | "start" | "stop" | "enable" | "disable",
  unit: string,
  sudoPattern = "sudo -n",
): string {
  if (!isServiceUnitName(unit)) throw new ValidationError(t("apiServersReload.unitNamePatternError"));
  // systemd writes a `-` inside a path or an instance as `\x2d`: the backslash would be the shell's, so such a name is quoted.
  unit = unit.includes("\\") ? shellQuote(unit) : unit;
  // The prefix is interpolated unquoted: only allowlisted values may reach the shell.
  const prefix = normalizeSudoPattern(sudoPattern);
  const sudo = prefix ? `${prefix} ` : "";
  switch (manager) {
    case "systemd":
      if (action === "status") return `systemctl status --no-pager -l -- ${unit}`;
      // Restart only a unit that has no reload at all ("Job type reload is not applicable"). When reload fails
      // on one that has it, the usual cause is a config the unit's own check refused: the old process is still
      // serving, and a restart would stop it and fail to start the new one. The failure is reported instead.
      if (action === "reload") {
        return `${sudo}systemctl reload -- ${unit} || { rc=$?; if [ "$(systemctl show -p CanReload --value -- ${unit} 2>/dev/null)" = "no" ]; then ${sudo}systemctl restart -- ${unit}; else (exit $rc); fi; }`;
      }
      return `${sudo}systemctl ${action} -- ${unit}`;

    case "openrc":
      // OpenRC: rc-service <service> <action>; enable/disable uses rc-update
      if (action === "enable") return `${sudo}rc-update add ${unit} default`;
      if (action === "disable") return `${sudo}rc-update del ${unit} default`;
      if (action === "status") return `rc-service ${unit} status`;
      return `${sudo}rc-service ${unit} ${action}`;

    case "sysvinit":
      // SysVinit: service <name> <action>; enable/disable uses update-rc.d or chkconfig
      if (action === "enable") return `${sudo}update-rc.d ${unit} enable`;
      if (action === "disable") return `${sudo}update-rc.d ${unit} disable`;
      if (action === "status") return `service ${unit} status`;
      return `${sudo}service ${unit} ${action}`;
  }
}

/**
 * 从 Server 记录上的 JSON 字段反序列化 OsDialect。
 * 如果字段为空或解析失败，返回 DEFAULT_DIALECT。
 *
 * The stored JSON may come from a config import, so every field that reaches a
 * shell (`sudoPattern`) or selects a command family (`packageManager`,
 * `serviceManager`) is allowlisted here instead of trusted.
 */
export function deserializeDialect(json: string | null | undefined): OsDialect {
  if (!json) return DEFAULT_DIALECT;
  try {
    const parsed = JSON.parse(json) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return DEFAULT_DIALECT;
    const raw = parsed as Record<string, unknown>;
    if (!isPackageManager(raw.packageManager) || !isServiceManager(raw.serviceManager)) return DEFAULT_DIALECT;
    const rawPaths = raw.configPaths && typeof raw.configPaths === "object" && !Array.isArray(raw.configPaths)
      ? raw.configPaths as Record<string, unknown>
      : {};
    return {
      packageManager: raw.packageManager,
      serviceManager: raw.serviceManager,
      distroName: stringOr(raw.distroName, DEFAULT_DIALECT.distroName),
      distroFamily: stringOr(raw.distroFamily, DEFAULT_DIALECT.distroFamily),
      defaultShell: stringOr(raw.defaultShell, DEFAULT_DIALECT.defaultShell),
      sudoPattern: normalizeSudoPattern(raw.sudoPattern),
      configPaths: {
        nginx: stringOr(rawPaths.nginx, DEFAULT_DIALECT.configPaths.nginx),
        sshd: stringOr(rawPaths.sshd, DEFAULT_DIALECT.configPaths.sshd),
        fail2ban: stringOr(rawPaths.fail2ban, DEFAULT_DIALECT.configPaths.fail2ban),
        docker: stringOr(rawPaths.docker, DEFAULT_DIALECT.configPaths.docker),
      },
      detectedAt: typeof raw.detectedAt === "string" ? raw.detectedAt : null,
    };
  } catch {
    return DEFAULT_DIALECT;
  }
}

const PACKAGE_MANAGERS: ReadonlySet<string> = new Set<PackageManager>(["apt", "dnf", "yum", "apk", "pacman", "zypper"]);
const SERVICE_MANAGERS: ReadonlySet<string> = new Set<ServiceManager>(["systemd", "openrc", "sysvinit"]);
/** Every preset emits "sudo -n"; "" (already root, no sudo) is the only other prefix a shell may receive. */
const SUDO_PATTERNS: ReadonlySet<string> = new Set(["", "sudo -n"]);

function isPackageManager(value: unknown): value is PackageManager {
  return typeof value === "string" && PACKAGE_MANAGERS.has(value);
}

function isServiceManager(value: unknown): value is ServiceManager {
  return typeof value === "string" && SERVICE_MANAGERS.has(value);
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

/** Logged in as root, a command needs no sudo, and a minimal system has none; any other login uses the dialect's prefix. */
export function sudoFor(server: { username: string; osDialect: string | null }): string {
  return server.username === "root" ? "" : deserializeDialect(server.osDialect).sudoPattern;
}

/** Any prefix outside the allowlist falls back to the non-interactive default rather than reaching a shell. */
export function normalizeSudoPattern(value: unknown): string {
  return typeof value === "string" && SUDO_PATTERNS.has(value) ? value : DEFAULT_DIALECT.sudoPattern;
}

/**
 * 序列化 OsDialect 为 JSON 字符串，用于存储到 Prisma。
 */
export function serializeDialect(dialect: OsDialect): string {
  return JSON.stringify(dialect);
}
