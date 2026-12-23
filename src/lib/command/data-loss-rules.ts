/** Commands that lose what a database, a volume, a cloud or a cluster holds, or the packages a host cannot do without. */
import { anyOf, anyStatement, inOrder, inStatement, operandsOf, program, word, type CommandTest } from "./command-text";
import { deletionOperands, isDisposable } from "./deletion-rules";

/** `docker volume rm`, and the `-v` / `--volumes` of `rm`, `down` and `prune`. What follows `run` or `exec` is the container's. */
const containerWords = operandsOf(program("(?:docker|podman|nerdctl)(?:-compose)?"));
export const removesVolumes = anyStatement((statement) => {
  const words = containerWords(statement) ?? [];
  const action = words.findIndex((entry) => /^(?:run|exec|volume|rm|down|prune)$/.test(entry));
  if (words[action] === "volume") return /^(?:rm|remove|prune)$/.test(words[action + 1] ?? "");
  // `podman system reset` starts from nothing.
  if (words[0] === "system" && words[1] === "reset") return true;
  return /^(?:rm|down|prune)$/.test(words[action] ?? "") && words.slice(action + 1).some((entry) => /^(?:-[a-z]*v[a-z]*|--volumes)$/.test(entry));
});

const SQL_CLIENT = /\b(?:psql|mysql|mariadb|sqlite3|sqlcmd|clickhouse-client|cockroach|cqlsh)\b/i;

/** Tasks of web frameworks and migration tools that drop every table, most of them to build it anew. */
const DROPS_EVERY_TABLE =
  /(?:^|[\s:])(?:migrate:(?:fresh|refresh|reset)|(?:db|database|schema):(?:drop|reset|wipe|purge|truncate_all|schema:load|seed:replant)(?::\w+)?|undo:all|pg:reset|ecto\.(?:drop|reset)|ef\s+database\s+drop|migrate\s+reset|migrate:rollback\s+--all|downgrade\s+base|manage\.py\s+(?:flush|reset_db|migrate\s+\S+\s+zero)|--force-reset|--accept-data-loss)(?=\s|$)/;

/** A database of a single file, and where servers and containers keep what they store: only a stale lock goes from there without damage. */
const DATA_FILES = /(?<!thumbs)\.(?:db|sqlite3?|mdb|mdf|ldf|rdb|ibd)$|^\/var\/lib\/(?:mysql|mariadb|postgresql|pgsql|mongodb?|redis|clickhouse|influxdb\d*|elasticsearch|opensearch|etcd|rabbitmq|docker\/volumes)(?:\/(?!.*\.(?:pid|lock|sock)$)|$)|^\/var\/lib\/docker\/?$/i;
const emptiedOperands = operandsOf(program("truncate|unlink|shred|Clear-Content"));
/** `: > app.db`, `echo '' > app.db` and `cp /dev/null app.db` leave an empty file. */
const EMPTIES_DATABASE_FILE = /^\s*(?:(?::|true|echo(?:\s+-n)?|cat\s+\/dev\/null)\s*)?\d*>\s*\S+\.(?:db|sqlite3?)(?=\s|$)|\bcp\s+\/dev\/null\s+\S+\.(?:db|sqlite3?)(?=\s|$)/i;

const LISTS_EVERY_KEY = /\s(?:KEYS\s+\*|--scan)(?=\s|$)/i;
const KEYS_NARROWED = /\s--pattern\s+(?!\*(?:\s|$))/i;
/** `redis-cli --scan | xargs redis-cli del`: what FLUSHDB does, one key after the other. */
const deletesEveryKey: CommandTest = ({ pipelines }) => pipelines.some((pipeline) => {
  const [listing, ...stages] = pipeline.split("|");
  return /\b(?:redis|valkey|keydb)-cli\b/i.test(listing!) && LISTS_EVERY_KEY.test(listing!) && !KEYS_NARROWED.test(listing!) &&
    stages.some((stage) => /\bxargs\b/.test(stage) && word("DEL|UNLINK", "i").test(stage));
});

export const destroysDatabase = anyOf(
  ({ text }) => /\bDROP\s+(?:DATABASE|SCHEMA|TABLE|KEYSPACE|OWNED)\b|\bTRUNCATE\s+TABLE\b|\bdropDatabase\s*\(|\bREPAIR_ALLOW_DATA_LOSS\b/i.test(text),
  // A backup loaded over the live database: what came in since is gone.
  anyOf(inStatement(program("pg_restore"), word("--clean|-c")), inStatement(program("mongorestore"), word("--drop"))),
  ({ text }) => /\bRESTORE\s+DATABASE\b[^\n]{0,300}?\bREPLACE\b/i.test(text),
  // A column or a partition goes with everything in it.
  ({ text }) => /\bALTER\s+TABLE\s+\S+\s+DROP\s+(?!CONSTRAINT|INDEX|KEY|FOREIGN|PRIMARY|CHECK|DEFAULT)\w/i.test(text),
  ({ text }) => /\bmongo(?:sh)?\b/i.test(text) && /\.(?:drop\(\s*\)|(?:deleteMany|remove)\(\s*\{\s*\}\s*\))/.test(text),
  ({ text }) => DROPS_EVERY_TABLE.test(text),
  anyStatement((statement) => EMPTIES_DATABASE_FILE.test(statement) ||
    [...(deletionOperands(statement) ?? []), ...(emptiedOperands(statement) ?? [])].some((operand) => DATA_FILES.test(operand) && !isDisposable(operand))),
  ({ text }) => SQL_CLIENT.test(text) && /\bTRUNCATE\s+\w/i.test(text),
  // Without a condition the statement reaches every row.
  ({ text }) => text.split(";").some((statement) => /\b(?:DELETE\s+FROM\s+\S|UPDATE\s+\S+\s+SET\s)/i.test(statement) && !/\bWHERE\s+(?!(?:1\s*=\s*1|1|true)\s*$)/i.test(statement)),
  ({ text }) => /\b(?:redis|valkey|keydb)-cli\b/i.test(text) && /\bFLUSH(?:ALL|DB)\b/i.test(text),
  deletesEveryKey,
  inStatement(program("dropdb|pg_dropcluster")),
  inStatement(program("(?:mysql|mariadb-)admin"), word("drop")),
  inStatement(program("wp"), word("db|site"), word("reset|drop|clean|empty|delete")),
  inStatement(program("migrate"), word("drop|-all")),
  inStatement(program("supabase|flyway|liquibase"), word("reset|clean|drop-?all", "i")),
  // Elasticsearch deletes an index by a request.
  anyStatement((statement) => /\bcurl\b/.test(statement) && /\s(?:-X\s*|--request[\s=])DELETE\b|\/_delete_by_query\b/i.test(statement) && /:9200\//.test(statement)),
);

/** The tools that manage something elsewhere, and the words that delete it there for good. */
const DELETING_TOOLS: ReadonlyArray<readonly [tools: string, words: string]> = [
  ["terraform|tofu|terragrunt|pulumi", "-{0,2}destroy"],
  ["aws", "terminate-instances|delete-\\S+"],
  ["az|gcloud|doctl|hcloud|oci|openstack|linode-cli|vultr-cli|scw|ibmcloud|eksctl|kops|k3d|kind|minikube|velero", "\\S*(?:delete(?:-batch)?|destroy|terminate)"],
  ["heroku|flyctl|fly|railway|wrangler|netlify|gh", "\\S*(?:delete|destroy)"],
  ["qm|pct|lxc|incus|multipass|vagrant", "destroy|delete|purge"],
  ["virsh", "undefine|vol-delete|pool-delete"],
  ["helm", "uninstall|delete"],
  ["kubeadm|microk8s|talosctl", "reset"],
  ["docker", "swarm\\s+leave"],
  ["ceph|rbd|gluster|borg", "rm|remove|delete|purge"],
  ["zfs", "rollback"],
  ["influx", "delete"],
  ["rabbitmqctl", "reset|force_reset|purge_queue|delete_\\S+"],
  ["kafka-topics(?:\\.sh)?", "--delete"],
  ["gitlab-ctl", "cleanse"],
  ["wsl", "--unregister"],
];

/** Kinds that take others or their data along. What `-f` names is not said here. */
const KUBERNETES_KINDS =
  /[\s,](?:ns|namespaces?|pvc?|persistentvolume(?:claim)?s?|crds?|customresourcedefinitions?|nodes?|statefulsets?|sts|secrets?|--all(?:-namespaces)?|-[fk]|--filename|--kustomize)(?=[\s/=,]|$)/i;

/** The disk of a whole machine. */
const MACHINE_DISK = /\.(?:qcow2|vhdx?|vmdk|vdi)$/i;

export const deletesManagedResource = anyOf(
  anyStatement((statement) => deletionOperands(statement)?.some((operand) => MACHINE_DISK.test(operand) && !isDisposable(operand)) ?? false),
  ...DELETING_TOOLS.map(([tools, words]) => inStatement(program(tools), word(words))),
  inStatement(program("kubectl|oc"), word("delete"), KUBERNETES_KINDS),
  inStatement(program("etcdctl|consul"), word("del|delete"), word("--prefix|--from-key|-recurse")),
  inStatement(program("(?:k3s(?:-agent)?|rke2)-uninstall\\.sh")),
  inStatement(program("Remove-(?:VM|VHD|SqlDatabase)")),
);

const PACKAGE_MANAGER = program("apt|apt-get|aptitude|dpkg|yum|dnf|zypper|pacman|rpm|apk");
const REMOVES_PACKAGE = word("(?:auto)?(?:remove|purge)|erase|del|--(?:remove|purge|erase)|-(?![a-zA-Z]*[qQ])[a-zA-Z]*[eRrP][a-zA-Z]*");
/** What a host needs to start, to be reached and to run its own tools. */
const ESSENTIAL_PACKAGES =
  /[\s=](?:openssh(?:-server)?|network-?manager|netplan\.io|systemd|libc6|glibc|kernel(?:-core)?|linux-(?:image-)?(?:\*|\$\(uname|generic|amd64|arm64)\S*|grub\S*|sudo|bash|coreutils|util-linux|openssl|python3)(?=\s|$)/i;
const removesEssential = inOrder(PACKAGE_MANAGER, REMOVES_PACKAGE, ESSENTIAL_PACKAGES);
/** Purged, a database's package takes its data along. */
const purgesDatabase = inOrder(program("apt|apt-get|aptitude|dpkg"), word("(?:auto)?purge|--purge|-P"), /\s(?:mysql|mariadb|percona|postgresql|mongodb|redis|influxdb|elasticsearch|clickhouse|rabbitmq)(?!\S*client)\S*/i);

export const removesEssentialPackage = anyOf(
  anyStatement(removesEssential),
  anyStatement((statement) => /\bansible\b/.test(statement) && /\bstate=absent\b/.test(statement) && /\sname=/.test(statement) && ESSENTIAL_PACKAGES.test(statement)),
  inStatement(program("Remove-WindowsCapability"), /\bOpenSSH\.Server\b/i),
  anyStatement(purgesDatabase),
  inStatement(program("snap"), word("remove"), word("--purge")),
);
