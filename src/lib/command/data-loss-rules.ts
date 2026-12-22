/** Commands that lose what a database or a container's volume holds. */
import { anyOf, anyStatement, inStatement, operandsOf, program, word } from "./command-text";

/** `docker volume rm`, and the `-v` / `--volumes` of `rm`, `down` and `prune`. What follows `run` or `exec` is the container's. */
const containerWords = operandsOf(program("(?:docker|podman|nerdctl)(?:-compose)?"));
export const removesVolumes = anyStatement((statement) => {
  const words = containerWords(statement) ?? [];
  const action = words.findIndex((entry) => /^(?:run|exec|volume|rm|down|prune)$/.test(entry));
  if (words[action] === "volume") return /^(?:rm|remove|prune)$/.test(words[action + 1] ?? "");
  return /^(?:rm|down|prune)$/.test(words[action] ?? "") && words.slice(action + 1).some((entry) => /^(?:-[a-z]*v[a-z]*|--volumes)$/.test(entry));
});

const SQL_CLIENT = /\b(?:psql|mysql|mariadb|sqlite3|sqlcmd|clickhouse-client|cockroach)\b/i;

export const destroysDatabase = anyOf(
  ({ text }) => /\bDROP\s+(?:DATABASE|SCHEMA|TABLE)\b|\bTRUNCATE\s+TABLE\b|\bdropDatabase\s*\(/i.test(text),
  ({ text }) => SQL_CLIENT.test(text) && /\bTRUNCATE\s+\w/i.test(text),
  // Without a condition the statement reaches every row.
  ({ text }) => text.split(";").some((statement) => /\b(?:DELETE\s+FROM\s+\S|UPDATE\s+\S+\s+SET\s)/i.test(statement) && !/\bWHERE\b/i.test(statement)),
  ({ text }) => /\b(?:redis|valkey|keydb)-cli\b/i.test(text) && /\bFLUSH(?:ALL|DB)\b/i.test(text),
  inStatement(program("dropdb")),
  inStatement(program("(?:mysql|mariadb-)admin"), word("drop")),
);
