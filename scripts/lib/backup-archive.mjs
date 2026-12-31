/** What a FILES or FULL archive may hold, and reading it without a second opinion on its names. */
import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";
import { IS_WINDOWS } from "./backup-common.mjs";
import { readBackupKeyCheck } from "./backup-key.mjs";

/** Manifest naming the archive member that holds file history bodies kept outside the app directory. */
export const FILE_VERSIONS_MANIFEST = "file-versions.json";
export const ENV_MEMBERS = [".env", ".env.production", ".env.local", ".env.runtime"];
export const INTEGRITY_MANIFEST = "backup-integrity.json";

export const RESTORE_DATA_ROOTS = ["storage", "uploads", "downloads", "logs"];
export const RECOVERY_KEY_MEMBER = "recovery-encryption-key.json";
const codeRoots = ["public", "prisma", "package.json", "package-lock.json"];
const manifests = [FILE_VERSIONS_MANIFEST, "external-data.json", INTEGRITY_MANIFEST, RECOVERY_KEY_MEMBER];

function memberName(raw) {
  const name = raw.replace(/^(?:\.\/)+/, "").replace(/\/$/, "");
  if (name === "." || name === "") return "";
  if (name.includes("\\") || name.split("/").some((part) => !part || part === ".." || part === "." ||
      (IS_WINDOWS && (/[<>:"|?*]|[. ]$/.test(part) || /^(?:CON|AUX|NUL|PRN|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(part)))) || /^[A-Za-z]:/.test(name)) {
    throw new Error(`unsafe archive member: ${raw.slice(0, 300)}`);
  }
  return name;
}

// Offline restore can be running as root with builder-provided node_modules.
// Read regular ustar/GNU/PAX members with Node built-ins only. Inspection and
// extraction use this same decoder; no second tar implementation resolves names.
const tarBlock = 512;
function tarNumber(field) {
  const text = field.toString("latin1").replace(/\0.*$/s, "").trim();
  let value;
  if (field[0] === 0x80) {
    value = 0;
    for (const byte of field.subarray(1)) value = value * 256 + byte;
  } else if (/^[0-7]*$/.test(text)) value = parseInt(text || "0", 8);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("invalid tar number");
  return value;
}
const tarText = bytes => bytes.toString("utf8").replace(/\0.*$/s, "");

function paxFields(body) {
  const fields = Object.create(null);
  for (let pos = 0; pos < body.length;) {
    const sep = body.indexOf(32, pos);
    const lengthText = body.toString("ascii", pos, sep);
    const end = pos + Number(lengthText);
    if (sep < 0 || !/^\d+$/.test(lengthText) || end <= sep + 1 || end > body.length || body[end - 1] !== 10) throw new Error("invalid PAX record");
    const record = body.toString("utf8", sep + 1, end - 1);
    const eq = record.indexOf("=");
    if (eq <= 0 || record.startsWith("GNU.sparse.") || record.startsWith("SCHILY.filetype=")) throw new Error("unsupported PAX record");
    fields[record.slice(0, eq)] = record.slice(eq + 1);
    pos = end;
  }
  return fields;
}

/** Visits each member in turn: its content as chunks, with `header`, and its name as a restore will use it. */
export async function walkArchive(archive, visit, signal) {
  signal?.throwIfAborted();
  const file = createReadStream(archive, { signal });
  const chunks = file.pipe(createGunzip());
  file.on("error", error => chunks.destroy(error));
  try {
    const iter = chunks[Symbol.asyncIterator]();
    let pending = Buffer.alloc(0);
    async function* take(length) {
      while (length) {
        if (!pending.length) {
          const next = await iter.next();
          if (next.done) throw new Error("truncated tar archive");
          pending = next.value;
        }
        const part = pending.subarray(0, length);
        pending = pending.subarray(part.length);
        length -= part.length;
        yield part;
      }
    }
    async function read(length) {
      const parts = [];
      for await (const part of take(length)) parts.push(part);
      return Buffer.concat(parts, length);
    }
    let local = {}, global = {};
    for (;;) {
      const header = await read(tarBlock);
      if (header.every(byte => byte === 0)) {
        // Drain through the gzip trailer, rejecting a second hidden archive.
        if (pending.some(Boolean)) throw new Error("unexpected trailing tar data");
        for (;;) {
          const next = await iter.next();
          if (next.done) return;
          if (next.value.some(Boolean)) throw new Error("unexpected trailing tar data");
        }
      }
      const checksum = tarNumber(header.subarray(148, 156));
      header.fill(32, 148, 156);
      if (header.reduce((sum, byte) => sum + byte, 0) !== checksum) throw new Error("invalid tar checksum");
      const flag = String.fromCharCode(header[156]);
      const magic = header.toString("latin1", 257, 263);
      if (magic !== "ustar\0" && magic !== "ustar ") throw new Error("unrecognized tar format");
      let size = tarNumber(header.subarray(124, 136));
      if (["L", "x", "g"].includes(flag)) {
        if (size > 1024 * 1024) throw new Error("oversized tar extension header");
        const body = await read(size);
        if (flag === "L") local.path = tarText(body);
        else if (flag === "g") global = { ...global, ...paxFields(body) };
        else local = { ...local, ...paxFields(body) };
      } else {
        const pax = { ...global, ...local };
        local = {};
        if (pax.size !== undefined) {
          size = Number(pax.size);
          if (!/^\d+$/.test(pax.size) || !Number.isSafeInteger(size)) throw new Error("invalid PAX size");
        }
        const prefix = magic === "ustar\0" ? tarText(header.subarray(345, 500)) : "";
        const name = pax.path ?? (prefix ? prefix + "/" : "") + tarText(header.subarray(0, 100));
        if (!["0", "\0", "5"].includes(flag)) throw new Error(`archive links and special files are not supported: ${name.slice(0, 300)}`);
        const type = flag === "5" ? "directory" : "file";
        const member = memberName(name);
        if (name.includes("\0") || (!member && type !== "directory")) throw new Error(`unsafe archive member: ${name.slice(0, 300)}`);
        const entry = take(size);
        entry.header = { type, name, size, mode: tarNumber(header.subarray(100, 108)) };
        await visit(entry, member);
        for await (const chunk of entry) void chunk; // drain unselected members
      }
      await read((tarBlock - size % tarBlock) % tarBlock);
    }
  } finally {
    chunks.destroy();
    file.destroy();
  }
}

export async function extractDatabaseMember(archive, targetDir, databaseMember, signal) {
  const target = path.join(targetDir, "database.sql.gz");
  let found = false;
  await walkArchive(archive, async (entry, name) => {
    if (name !== "database.sql.gz") return;
    if (entry.header.type !== "file" || entry.header.name !== databaseMember) throw new Error("invalid database member");
    await pipeline(entry, createWriteStream(target, { flags: "wx", mode: 0o600 }), { signal });
    found = true;
  }, signal);
  if (!found) throw new Error("archive does not contain database.sql.gz");
  return target;
}

const withinMember = (name, root) => name === root || name.startsWith(root + "/");

export async function inspectArchive(archive, signal) {
  const members = new Map();
  const metadata = new Map();
  let databaseMember = null;
  await walkArchive(archive, async (entry, name) => {
    if (!name) return;
    if (members.has(name)) throw new Error("duplicate archive member");
    const { type, size } = entry.header;
    members.set(name, { type, size });
    if (name === "database.sql.gz") {
      if (type !== "file") throw new Error("invalid database member");
      databaseMember = entry.header.name;
    }
    if (manifests.includes(name)) {
      if (type !== "file" || size > 1024 * 1024) throw new Error("invalid archive manifest");
      const parts = [];
      for await (const chunk of entry) parts.push(chunk);
      const manifest = JSON.parse(Buffer.concat(parts).toString("utf8"));
      if (manifest?.version !== 1) throw new Error("invalid archive manifest version");
      metadata.set(name, manifest);
    }
  }, signal);
  function declaredRoot(entry, history) {
    if (typeof entry?.member !== "string" || !entry.member || memberName(entry.member) !== entry.member ||
        !members.has(entry.member) || (history && members.get(entry.member).type !== "directory") ||
        [...codeRoots, ...manifests, ...ENV_MEMBERS, "database.sql.gz"].some((r) => withinMember(entry.member, r)) ||
        (!history && RESTORE_DATA_ROOTS.some((r) => withinMember(entry.member, r)))) throw new Error("invalid archive data root");
    return entry.member;
  }
  const versions = metadata.get(FILE_VERSIONS_MANIFEST);
  const history = versions ? declaredRoot(versions, true) : null;
  const external = metadata.get("external-data.json");
  if (external && !Array.isArray(external.paths)) throw new Error("invalid external data manifest");
  const roots = (external?.paths ?? []).map((r) => declaredRoot(r, false));
  const files = new Set();
  const overlay = { count: 0, bytes: 0, examples: /** @type {string[]} */ ([]), historyCount: 0 };
  for (const [name, { type, size }] of members) {
    if (RESTORE_DATA_ROOTS.includes(name) && type !== "directory") throw new Error("invalid data directory");
    if (ENV_MEMBERS.includes(name) && type !== "file") throw new Error("invalid environment member");
    const inHistory = history && withinMember(name, history);
    const isData = inHistory || RESTORE_DATA_ROOTS.some((r) => withinMember(name, r));
    if (type === "file" && isData) {
      overlay.count++;
      overlay.bytes += size;
      if (inHistory) overlay.historyCount++;
      if (overlay.examples.length < 6) overlay.examples.push(name.slice(0, 256));
    }
    if (isData || ENV_MEMBERS.includes(name) || name === RECOVERY_KEY_MEMBER) files.add(name);
    else if (name !== "database.sql.gz" && !manifests.includes(name) && !codeRoots.some((r) => withinMember(name, r)) &&
      !roots.some((r) => withinMember(name, r)) && !(type === "directory" && [...roots, history].some((r) => r?.startsWith(name + "/")))) {
      throw new Error("archive contains an unrecognized installation member");
    }
  }
  const integrity = metadata.get(INTEGRITY_MANIFEST);
  const encryptionKeyCheck = readBackupKeyCheck(integrity?.encryptionKeyCheck);
  return { databaseMember, files, history, externalRoots: roots, sourceSchema: integrity?.databaseSchema, encryptionKeyCheck, overlay };
}

/** Extract only exact planned members into private staging. */
export async function extractRestoreFiles(archive, staging, plan) {
  await walkArchive(archive, async (entry, name) => {
    if (!plan.files.has(name)) return;
    const history = plan.history && withinMember(name, plan.history);
    const dest = history ? path.join(staging + "-file-versions", name.slice(plan.history.length)) : path.join(staging, name);
    if (entry.header.type === "directory") await fs.mkdir(dest, { recursive: true, mode: 0o700 });
    else {
      await fs.mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
      await pipeline(entry, createWriteStream(dest, { flags: "wx", mode: entry.header.mode & 0o777 }));
    }
  });
}
