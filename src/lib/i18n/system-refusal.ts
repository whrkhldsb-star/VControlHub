import type { Locale } from "./core";

/**
 * Why the file system of the platform's own host refused, in words for people. Node's name the host's directories, in
 * English: "EACCES: permission denied, unlink '/var/lib/vcontrolhub/storage/…'".
 */
const REFUSALS = {
  denied: {
    en: "The system account this site runs as may not use it on the server: another account owns it, or a program has it open.",
    zh: "运行本站的系统账号在服务器上无权使用它：它属于别的账号，或正被别的程序占用。",
  },
  inUse: { en: "A program on the server has it open.", zh: "服务器上有程序正在使用它。" },
  full: { en: "The server's disk is full.", zh: "服务器的磁盘已满。" },
  readOnly: { en: "The server's disk can only be read.", zh: "服务器的磁盘是只读的。" },
  busy: { en: "The server has too many files open. Try again in a moment.", zh: "服务器打开的文件太多，请稍后再试。" },
  nameTooLong: { en: "The name is too long for the server's disk.", zh: "名称太长，服务器的磁盘存不下。" },
} as const satisfies Record<string, Record<Locale, string>>;

const CODES: Readonly<Record<string, keyof typeof REFUSALS>> = {
  EACCES: "denied", EPERM: "denied", EBUSY: "inUse", ENOSPC: "full", EDQUOT: "full", EROFS: "readOnly",
  EMFILE: "busy", ENFILE: "busy", ENAMETOOLONG: "nameTooLong",
};

/** Null for anything else: a refused connection or program start is another matter, and its caller's to word. */
export function systemRefusal(error: unknown, locale: Locale): string | null {
  if (!(error instanceof Error) || !("code" in error) || !("syscall" in error)) return null;
  const { code, syscall } = error;
  if (typeof code !== "string" || typeof syscall !== "string" || /^(?:connect|listen|bind|getaddrinfo|spawn)/.test(syscall)) return null;
  const refusal = CODES[code];
  return refusal ? REFUSALS[refusal][locale] : null;
}
