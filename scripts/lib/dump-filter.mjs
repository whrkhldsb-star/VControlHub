/** A database dump statement by statement: what a restore takes, a drill and a new backup check. */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { ALLOWED_PSQL_META_LINE, SAFE_CLIENT_ENCODING_LINE, scanSqlLineForMetaCommands } from "./dump-lines.mjs";

const PG_IDENT_SRC = `(?:"(?:[^"\\r\\n]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)`;

function decodePgIdent(token) {
  if (token.startsWith('"') && token.endsWith('"')) {
    return token.slice(1, -1).replaceAll('""', '"');
  }
  return token.toLowerCase();
}

// Dump input is data, not a migration language. Recognize only complete
// pg_dump productions used by this application. Do not pass arbitrary DDL
// expressions or stored code through just because the first target is local.
const TRIGGER_FUNCTION = /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+([a-z_]\w*)\s*\(\s*\)\s+RETURNS\s+trigger\b[^;]*?\bAS\s+(\$\w*\$)([\s\S]*?)\2/gi;
const bodyHash = body => createHash("sha256").update(body.replaceAll("\r\n", "\n")).digest("hex");
/** Each trigger function the migrations define, with the SHA-256 of every body it has had (an older dump carries an older body): the only stored code a dump may create, and what the reset before an import drops. @returns {Promise<Map<string, Set<string>>>} */
export async function triggerFunctions(migrationsDir) {
  const functions = new Map(), missing = error => { if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null; throw error; };
  for (const entry of (await fs.readdir(migrationsDir).catch(missing)) ?? []) {
    const sql = (await fs.readFile(path.join(migrationsDir, entry, "migration.sql"), "utf8").catch(missing)) ?? "";
    for (const [, name, , body] of sql.matchAll(TRIGGER_FUNCTION)) functions.set(name.toLowerCase(), (functions.get(name.toLowerCase()) ?? new Set()).add(bodyHash(body)));
  }
  return functions;
}
const dumpToken = /[ \t\r\n]+|--[^\r\n]*|\/\*|"(?:[^"]|"")*"|'(?:[^']|'')*'|\$(?:[A-Za-z_]\w*)?\$|[a-zA-Z_][\w$]*|\d+(?:\.\d+)?|::|<>|[(),.\[\];=~-]/gy;

function inspectDumpStatement(sql, schema, enums, functions) {
  const t = [];
  // A statement is never COPY data: its start says what to look at.
  const reject = (why = "Unrecognized or unsafe SQL statement in database dump") => { throw new Error(`${why}: ${sql.trimStart().slice(0, 200).replace(/\s+/g, " ")}`); };
  for (let at = 0; at < sql.length;) {
    dumpToken.lastIndex = at;
    const m = dumpToken.exec(sql);
    if (!m) reject();
    at = dumpToken.lastIndex;
    const v = m[0];
    if (v.startsWith("/*")) {
      let depth = 1;
      while (depth && at < sql.length) {
        if (sql.startsWith("/*", at)) { depth++; at += 2; }
        else if (sql.startsWith("*/", at)) { depth--; at += 2; }
        else at++;
      }
      if (depth) reject();
    } else if (v.startsWith("$")) {
      const end = sql.indexOf(v, at);
      if (end < 0) reject();
      t.push({ body: sql.slice(at, end) }); at = end + v.length;
    } else if (!/^[ \t\r\n]|^--/.test(v)) t.push(v);
  }
  if (!t.length) return "trivia";
  let pos = 0;
  const peek = () => t[pos];
  const take = word => {
    if (typeof peek() !== "string" || peek().toUpperCase() !== word) return false;
    pos++;
    return true;
  };
  const need = word => { if (!take(word)) reject(); };
  const any = (...words) => words.some(take);
  const ident = () => {
    const v = t[pos++];
    if (typeof v !== "string" || !/^(?:[a-zA-Z_][\w$]*|"(?:[^"]|"")+")$/.test(v)) reject();
    return decodePgIdent(v);
  };
  const scope = name => { if (name !== schema) reject(`Refusing out-of-scope schema (target schema is "${schema}")`); };
  const object = () => { scope(ident()); need("."); return ident(); };
  const string = () => { const v = t[pos++]; if (typeof v !== "string" || !v.startsWith("'")) reject(); return v.slice(1, -1).replaceAll("''", "'"); };
  const number = () => { if (typeof peek() !== "string" || !/^\d+(?:\.\d+)?$/.test(t[pos++])) reject(); };
  const list = (item, open = "(", close = ")") => { need(open); if (!take(close)) { do { item(); } while (take(",")); need(close); } };
  const args = () => { need("("); need(")"); };
  const ifExists = () => { if (take("IF")) need("EXISTS"); };
  const type = () => {
    if (t[pos + 1] === ".") { if (!enums.has(object())) reject(); }
    else if (take("DOUBLE")) need("PRECISION");
    else if (take("TIMESTAMP")) {
      if (take("(")) { number(); need(")"); }
      if (any("WITH", "WITHOUT")) { need("TIME"); need("ZONE"); }
    } else if (take("CHARACTER")) { need("VARYING"); if (take("(")) { number(); need(")"); } }
    else if (take("NUMERIC")) { if (take("(")) { number(); if (take(",")) number(); need(")"); } }
    else if (!any("INTEGER", "INT", "BIGINT", "BOOLEAN", "TEXT", "JSONB", "DATE", "BYTEA")) reject();
    if (take("[")) need("]");
  };
  const literal = () => {
    if (typeof peek() === "string" && peek().startsWith("'")) string();
    else if (take("NOW")) args();
    else if (!any("CURRENT_TIMESTAMP", "FALSE", "TRUE", "NULL")) { take("-"); number(); }
    if (take("::")) type();
  };
  // Boolean operators only, with no general SQL function/subquery escape.
  const atom = () => {
    if (take("(")) { expression(); need(")"); }
    else if (take("NOT")) atom();
    else if (take("ANY")) { need("("); need("ARRAY"); list(literal, "[", "]"); need(")"); }
    else if (any("OLD", "NEW")) { need("."); ident(); }
    else if (/^(?:'|\d|false$|true$)/i.test(peek())) literal();
    else ident();
  };
  const expression = () => {
    atom();
    while (true) {
      if (take("IS")) { take("NOT"); if (take("NULL")) continue; need("DISTINCT"); need("FROM"); }
      else if (!any("AND", "OR", "=", "<>", "~")) return;
      atom();
    }
  };
  const predicate = () => { need("("); expression(); need(")"); };
  const column = () => {
    if (take("CONSTRAINT")) { ident(); need("CHECK"); predicate(); return; }
    ident(); type();
    if (take("DEFAULT")) {
      const array = () => { need("ARRAY"); list(literal, "[", "]"); if (take("::")) type(); };
      // Elements with a precision are cast twice: (ARRAY[]::timestamp without time zone[])::timestamp(3) without time zone[].
      if (take("(")) { array(); need(")"); need("::"); type(); }
      else if (typeof peek() === "string" && peek().toUpperCase() === "ARRAY") array();
      else literal();
    }
    // Since PostgreSQL 18 a renamed column can retain its original NOT NULL constraint name.
    if (take("CONSTRAINT")) { ident(); need("NOT"); need("NULL"); }
    else if (take("NOT")) need("NULL");
  };
  let action = "keep";
  if (take("COPY")) {
    object(); if (peek() === "(") list(ident); need("FROM"); need("STDIN"); action = "copy";
  } else if (take("CREATE")) {
    if (take("SCHEMA")) { scope(ident()); action = "drop"; }
    else if (take("TYPE")) { const name = object(); need("AS"); need("ENUM"); list(string); enums.add(name); }
    else if (take("FUNCTION")) {
      const fn = object(); args(); need("RETURNS"); need("TRIGGER"); need("LANGUAGE"); need("PLPGSQL"); need("AS");
      const body = t[pos++]?.body;
      if (typeof body !== "string" || !functions.get(fn)?.has(bodyHash(body))) reject();
    } else if (take("TRIGGER")) {
      ident(); if (!any("AFTER", "BEFORE")) reject();
      do { if (!any("INSERT", "UPDATE", "DELETE")) reject(); if (take("OF")) { do { ident(); } while (take(",")); } } while (take("OR"));
      need("ON"); object(); need("FOR"); need("EACH"); need("ROW"); if (take("WHEN")) predicate();
      need("EXECUTE"); if (!any("FUNCTION", "PROCEDURE") || !functions.has(object())) reject(); args();
    } else if (any("UNIQUE", "INDEX")) {
      if (t[pos-1].toUpperCase() === "UNIQUE") need("INDEX");
      ident(); need("ON");
      object(); if (take("USING")) need("BTREE");
      need("(");
      do {
        ident();
        any("ASC", "DESC");
        if (take("NULLS") && !any("FIRST", "LAST")) reject();
      } while (take(","));
      need(")");
      // A partial index's predicate, as pg_dump prints it: the same function-free boolean grammar as a trigger's WHEN.
      if (take("WHERE")) expression();
    } else { take("UNLOGGED"); need("TABLE"); object(); list(column); }
  } else if (take("DROP")) {
    if (take("SCHEMA")) { ifExists(); scope(ident()); action = "drop"; }
    else if (take("TRIGGER")) { ifExists(); ident(); need("ON"); object(); }
    else { const fn = take("FUNCTION"); if (!fn && !any("TABLE", "INDEX", "TYPE", "SEQUENCE", "VIEW")) reject(); ifExists(); object(); if (fn) args(); }
  } else if (take("ALTER")) {
    if (take("SCHEMA")) { scope(ident()); need("OWNER"); need("TO"); ident(); action = "drop"; }
    else {
      need("TABLE"); ifExists(); take("ONLY"); object();
      if (take("DROP")) { need("CONSTRAINT"); ifExists(); ident(); }
      else {
        need("ADD"); if (take("CONSTRAINT")) ident();
        if (take("FOREIGN")) { need("KEY"); list(ident); need("REFERENCES"); object(); list(ident);
          while (take("ON")) { if (!any("DELETE", "UPDATE")) reject(); if (take("SET")) need("NULL"); else if (take("NO")) need("ACTION"); else if (!any("CASCADE", "RESTRICT")) reject(); }
        } else { if (take("PRIMARY")) need("KEY"); else need("UNIQUE"); list(ident); }
      }
    }
  } else if (take("COMMENT")) { need("ON"); need("SCHEMA"); scope(ident()); need("IS"); string(); action = "drop"; }
  else if (any("GRANT", "REVOKE")) {
    const grant = t[pos - 1].toUpperCase() === "GRANT";
    do { if (take("ALL")) take("PRIVILEGES"); else if (!any("USAGE", "CREATE")) reject(); } while (take(","));
    need("ON"); need("SCHEMA"); scope(ident()); need(grant ? "TO" : "FROM");
    do { ident(); } while (take(","));
    if (grant && take("WITH")) { need("GRANT"); need("OPTION"); }
    action = "drop";
  }
  else if (take("SELECT")) {
    if (!take("1")) {
      need("PG_CATALOG"); need(".");
      if (take("SET_CONFIG")) { need("("); if (string() !== "search_path") reject(); need(","); if (string() !== "") reject(); need(","); need("FALSE"); need(")"); action = "drop"; }
      else { need("SETVAL"); need("("); const ref = new RegExp(`^(${PG_IDENT_SRC})\\.${PG_IDENT_SRC}$`).exec(string()); if (!ref) reject(); scope(decodePgIdent(ref[1])); need(","); number(); need(","); if (!any("TRUE", "FALSE")) reject(); need(")"); }
    }
  } else if (take("SET")) {
    if (take("SEARCH_PATH")) { if (!any("=", "TO")) reject(); do { const name = ident(); if (name !== "pg_catalog") scope(name); } while (take(",")); action = "drop"; }
    else if (take("CLIENT_ENCODING")) {
      need("=");
      const encoding = string();
      if (!/^\w+$/.test(encoding) || !SAFE_CLIENT_ENCODING_LINE.test(`SET client_encoding = '${encoding}';`)) reject();
    } else {
      const setting = ident(); need("=");
      const allowed = new Map(Object.entries({ statement_timeout: "0", lock_timeout: "0", idle_in_transaction_session_timeout: "0", transaction_timeout: "0", standard_conforming_strings: "ON", check_function_bodies: "FALSE", xmloption: "CONTENT", client_min_messages: "WARNING", row_security: "OFF", default_tablespace: "''", default_table_access_method: "HEAP" }));
      if (!allowed.has(setting)) reject(); need(allowed.get(setting));
    }
  } else reject();
  need(";"); if (pos !== t.length) reject();
  return action;
}

/**
 * Refuse psql meta-commands except COPY terminators and pg_dump's restrict
 * guards, which are blanked: the restore supplies an outer \restrict.
 * Validate entire statements, drop schema management commands and reject
 * access to sibling schemas.
 *
 * @param {{ targetSchema: string, functions?: Map<string, Set<string>> }} options
 */
export function createPsqlMetaCommandFilter({ targetSchema, functions = new Map() }) {
  return async function* filterPsqlMetaCommands(chunks) {
    let carry = "";
    let inCopyData = false;
    let statement = "";
    const enums = new Set();
    const sqlState = { inSingleQuote: false, escapeString: false, inDoubleQuote: false, dollarTag: null, blockCommentDepth: 0 };

    const inspectLine = (rawLine) => {
      // Windows pg_dump can produce CRCRLF for stored function sources that
      // already use CRLF. Treat trailing CRs as physical line endings only.
      const line = rawLine.replace(/\r+$/, "");
      if (/[\0\r]/.test(line)) throw new Error("Unexpected control byte in database dump");
      if (inCopyData) {
        if (line === "\\.") inCopyData = false;
        return rawLine;
      }
      const startedClean = !sqlState.inSingleQuote && !sqlState.inDoubleQuote && !sqlState.dollarTag && sqlState.blockCommentDepth === 0;
      const ends = [];
      scanSqlLineForMetaCommands(line, sqlState, ends);
      const endedClean = !sqlState.inSingleQuote && !sqlState.inDoubleQuote && !sqlState.dollarTag && sqlState.blockCommentDepth === 0;
      if (startedClean && ALLOWED_PSQL_META_LINE.test(line)) {
        if (statement.trim()) throw new Error("Unexpected dump meta-command inside SQL statement");
        return "";
      }
      if (!statement && startedClean && /^[ \t]*(?:--|$)/.test(line)) return rawLine;
      let start = 0, out = "";
      for (const end of ends) {
        statement += line.slice(start, end + 1);
        const action = inspectDumpStatement(Buffer.from(statement, "latin1").toString("utf8"), targetSchema, enums, functions);
        if (action !== "drop") out += statement;
        statement = ""; start = end + 1;
        if (action === "copy") {
          if (line.slice(start).trim()) throw new Error("Unexpected SQL after COPY header");
          inCopyData = true;
        }
      }
      statement += line.slice(start) + "\n";
      if (statement.length > 4 * 1024 * 1024) throw new Error("Oversized dump statement");
      if (endedClean && /^[ \t\n]*(?:--[^\n]*)?\n$/.test(statement)) { out += statement.slice(0, -1); statement = ""; }
      // The caller supplies the physical newline. Do not synthesize one in
      // the middle of buffered literals or emit unvalidated SQL fragments.
      return out;
    };

    for await (const chunk of chunks) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      // Search only the new bytes. Rescanning an unfinished COPY row at every chunk is quadratic.
      const text = buf.toString("latin1");
      let start = 0;
      let nl = text.indexOf("\n", start);
      let out = "";
      while (nl !== -1) {
        const rawLine = carry + text.slice(start, nl);
        carry = "";
        out += inspectLine(rawLine) + "\n";
        start = nl + 1;
        nl = text.indexOf("\n", start);
      }
      // Yield only complete lines that passed inspection; keep any unterminated
      // trailing fragment buffered until its newline or EOF is inspected.
      if (out.length > 0) {
        yield Buffer.from(out, "latin1");
      }
      carry += text.slice(start);
    }
    if (carry.length > 0) {
      yield Buffer.from(inspectLine(carry), "latin1");
    }
    if (inCopyData || (statement && inspectDumpStatement(statement, targetSchema, enums, functions) !== "trivia")) throw new Error("Incomplete database dump statement");
  };
}

/** Stream through the same EOF check before psql commits or a read-only drill succeeds. */
export async function* checkedDatabaseDump(chunks) {
  let tail = "";
  for await (const chunk of chunks) {
    tail = (tail + chunk.subarray(-4096).toString("latin1")).slice(-4096);
    yield chunk;
  }
  if (!/^-- PostgreSQL database dump complete\r?$/m.test(tail)) throw new Error("Missing pg_dump completion marker");
}

/** What a dump passes on its way into psql. A drill and a new backup read it through the same checks: what they pass, the restore takes. */
export function restoreDumpChecks(schema, functions) {
  return [createPsqlMetaCommandFilter({ targetSchema: schema, functions }), checkedDatabaseDump, chunks => checkRestoreSchema(chunks, schema)];
}

export async function* checkRestoreSchema(chunks, schema) {
  let head = Buffer.alloc(0);
  let checked = false;
  const verify = () => {
    const marker = /^-- VControlHub application schema ([0-9a-f]+)\r?$/m.exec(head.toString());
    if (marker && marker[1] !== Buffer.from(schema).toString("hex")) throw new Error("Backup and target application schemas differ");
  };
  for await (const chunk of chunks) {
    if (!checked) {
      const prefix = chunk.subarray(0, 256 - head.length);
      head = Buffer.concat([head, prefix]);
      if (head.length < 256) continue;
      verify();
      checked = true;
      yield head;
      if (prefix.length < chunk.length) yield chunk.subarray(prefix.length);
      continue;
    }
    yield chunk;
  }
  if (!checked && head.length) {
    verify();
    yield head;
  }
}
