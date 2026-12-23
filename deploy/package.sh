#!/usr/bin/env bash
# Install and upgrade source the same release checks used to create the archive.
check_build_memory() {
  local heap="${VCONTROLHUB_BUILD_HEAP_MB:-4096}" available
  if [[ ${NODE_OPTIONS:-} =~ --max[-_]old[-_]space[-_]size[=\ ]([0-9]+) ]]; then heap="${BASH_REMATCH[1]}"; fi
  # Node reports available physical memory subject to the process's cgroup limit.
  available="$(node -p 'Math.floor(process.availableMemory() / 1024 ** 2)' 2>/dev/null || true)"
  if [[ ! ${available} =~ ^[0-9]+$ ]]; then
    warn "Unable to check available RAM for next build (heap ${heap} MiB)."
  elif [[ ${heap} =~ ^[0-9]+$ ]] && (( available < heap )); then
    warn "Only ${available} MiB RAM available for next build (heap ${heap} MiB). The build may run out of memory. Use a Linux --prebuilt release or free memory first."
  fi
}

# Hash the unpacked files, including npm's relative bin links. Walk the actual
# tree during verification so an unlisted file cannot shadow a checked module.
prebuilt_manifest() (
  cd -- "$2"
  "${3:-node}" --input-type=module - "$1" <<'NODE'
import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readFileSync, readlinkSync, readSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, resolve, sep } from "node:path";

function fail(message) {
  console.error("Prebuilt release: " + message);
  process.exit(1);
}

const writing = process.argv[2] === "write";
const file = "prebuilt-manifest.json";
const glibc = process.report.getReport().header.glibcVersionRuntime;
if (process.platform !== "linux" || !glibc) fail("requires Linux with glibc");
const runtime = {
  schemaVersion: 1,
  version: JSON.parse(readFileSync("package.json", "utf8")).version,
  platform: process.platform,
  arch: process.arch,
  libc: "glibc",
  nodeMajor: Number(process.versions.node.split(".")[0]),
  nodeAbi: process.versions.modules,
};
if (typeof runtime.version !== "string" || !runtime.version) fail("missing package version");
const publicEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.startsWith("NEXT_PUBLIC_")));
const manifest = writing ? { ...runtime, libcVersion: glibc, publicBuildEnv: publicEnv, sha256: {} }
  : JSON.parse(readFileSync(file, "utf8"));
for (const [key, value] of Object.entries(runtime)) {
  if (manifest[key] !== value) fail(key + " mismatch (host expects " + value + ")");
}
if (!/^\d+\.\d+$/.test(manifest.libcVersion) || glibc.localeCompare(manifest.libcVersion, "en", { numeric: true }) < 0) {
  fail("incompatible glibc version, host has " + glibc);
}
if (!manifest.sha256 || !manifest.publicBuildEnv) fail("missing checksums or public build settings");
const keys = new Set([...Object.keys(publicEnv), ...Object.keys(manifest.publicBuildEnv)]);
const changed = [...keys].filter(key => publicEnv[key] !== manifest.publicBuildEnv[key]);
if (changed.length) console.warn("Browser bundle uses prebuilt values for " + changed.join(", ") + ". Use a source build to change them.");

const buffer = Buffer.allocUnsafe(256 * 1024);
const modules = resolve("node_modules") + sep;
function check(path) {
  const stat = lstatSync(path);
  if (!writing && process.getuid?.() === 0 && (stat.uid !== 0 || (!stat.isSymbolicLink() && (stat.mode & 0o022)))) {
    fail("expected an administrator-owned release: " + path);
  }
  if (stat.isDirectory()) {
    for (const name of readdirSync(path).sort()) check(path + "/" + name);
    return;
  }
  const hash = createHash("sha256");
  if (stat.isSymbolicLink()) {
    const link = readlinkSync(path);
    if (!path.startsWith("node_modules/") || isAbsolute(link) || !realpathSync(path).startsWith(modules)) {
      fail("invalid release link: " + path);
    }
    hash.update("link\0" + link);
  } else if (stat.isFile()) {
    const fd = openSync(path, "r");
    let count;
    while ((count = readSync(fd, buffer)) > 0) hash.update(buffer.subarray(0, count));
    closeSync(fd);
  } else fail("invalid release entry: " + path);
  const digest = hash.digest("hex");
  if (writing) manifest.sha256[path] = digest;
  else {
    if (manifest.sha256[path] !== digest) fail("SHA-256 mismatch: " + path);
    delete manifest.sha256[path];
  }
}
for (const path of [".next", "dist", "node_modules", "prisma", "deploy", "scripts", "public", "src/generated/route-catalog.json",
  "package.json", "package-lock.json", "prisma.config.ts", "next.config.ts"]) check(path);
if (!writing && Object.keys(manifest.sha256).length) fail("missing checksummed release files");
for (const path of [".next/server", ".next/static"]) {
  if (!readdirSync(path).length) fail("empty Next.js output: " + path);
}
for (const path of [".next/BUILD_ID", "dist/server.js", "dist/worker.js", "dist/ssh-ws-proxy.js", "dist/seed.js", "dist/seal-stored-secrets.js",
  "node_modules/.prisma/client/index.js", "node_modules/.bin/prisma",
  "node_modules/next/package.json", "node_modules/@prisma/client/package.json", "prisma/schema.prisma", "deploy/check-upgrade-migrations.mjs"]) {
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || !stat.size) fail("missing artifact: " + path);
}
if (!readdirSync("prisma/migrations").some(name => statSync("prisma/migrations/" + name + "/migration.sql", { throwIfNoEntry: false })?.size)) {
  fail("missing Prisma migrations");
}
if (writing) writeFileSync(file, JSON.stringify(manifest, null, 2) + "\n");
NODE
)

verify_prebuilt() {
  local source=$1 node_bin=${2:-node}
  [[ -f ${source}/prebuilt-manifest.json ]] || fail "A prebuilt release requires prebuilt-manifest.json in SOURCE_DIR"
  "${node_bin}" "${SCRIPT_DIR}/check-node-version.mjs"
  with_public_build_env "${APP_DIR}" "${ENV_FILE}" prebuilt_manifest verify "${source}" "${node_bin}"
  log "Verified prebuilt Linux release in ${source}"
}

# Only database commands inherit the installation secrets. Keep their writable
# scratch tree separate from both the release and the installed environment.
with_install_env() (
  set -a
  load_install_settings "${ENV_FILE}"
  set +a
  # compat(remove by 2027-06-30): older upgrades use SKIP_PRE_BACKUP=1 to opt out.
  if [[ ${SKIP_PRE_BACKUP:-0} == 1 ]]; then export SKIP_PRE_MIGRATE_BACKUP=true; fi
  "$@"
)

prepare_release_inputs() {
  local release=$1 stage=$2
  if [[ ${SKIP_BUILD:-0} == 1 ]]; then
    cp -a -- "${release}/node_modules" "${release}/dist" "${stage}/"
  fi
  copy_build_inputs "${release}" "${stage}"
}

# Keep the newest PRE_MIGRATE_BACKUP_KEEP (default 5) pre-migration snapshots in
# a directory, by the UTC timestamp in their names. Dumps named pre-upgrade-* by
# earlier upgrades count as snapshots. scripts/release-migrate.mjs applies the
# same rule wherever it may write the snapshot itself.
prune_pre_migrate_snapshots() {
  local dir=$1 keep=$2 protected=${3:-} stamp name
  [[ ${keep} =~ ^[0-9]+$ ]] || keep=5
  (( keep >= 1 )) || keep=1
  [[ -z ${protected} ]] || keep=$((keep - 1))
  while read -r stamp name; do
    [[ ${name} != "${protected}" ]] || continue
    if (( keep > 0 )); then
      keep=$((keep - 1))
      continue
    fi
    rm -f -- "${dir}/${name}" || warn "Kept older snapshot ${name}"
  done < <(find "${dir}" -maxdepth 1 -type f -printf '%f\n' |
    sed -nE 's/^pre-(migrate|upgrade)-([0-9]{8}T[0-9]{6}Z)\.sql\.gz$/\2 &/p' | sort -r)
}

# Keep the newest UPGRADE_RELEASES_KEEP (default 3) of the programs upgrades have
# replaced: each is a complete one of about 1.5 GB. Only directories under the name
# an upgrade archives them by are removed, in the order they were replaced.
prune_archived_releases() {
  local dir=$1 keep=$2 name
  [[ ${keep} =~ ^[0-9]+$ ]] || keep=3
  (( keep >= 1 )) || keep=1
  while read -r _ name; do
    rm -rf --one-file-system -- "${dir}/${name}" || warn "Kept an older release: ${dir}/${name}"
  done < <(find "${dir}" -mindepth 1 -maxdepth 1 -type d -name '.vch-upgrade.????????' -printf '%T@ %f\n' |
    sort -rn | tail -n "+$((keep + 1))")
}

# On a separate mount, copy to an unnamed inode on that mount and link the
# open descriptor only after the complete snapshot has the intended owner.
copy_pre_migrate_snapshot() {
  python3 -I - "$1" "$2" <<'PY'
import os
import shutil
import sys

source, name = sys.argv[1:]
with open(source, "rb") as src, os.fdopen(os.open(".", os.O_TMPFILE | os.O_WRONLY, 0o600), "wb") as dst:
    shutil.copyfileobj(src, dst)
    dst.flush()
    owner = os.fstat(src.fileno())
    os.fchown(dst.fileno(), owner.st_uid, owner.st_gid)
    os.fchmod(dst.fileno(), 0o600)
    os.fsync(dst.fileno())
    directory = os.open(".", os.O_DIRECTORY)
    try:
        os.link(f"/proc/self/fd/{dst.fileno()}", name, dst_dir_fd=directory, follow_symlinks=True)
    finally:
        os.close(directory)
PY
}

# Pin the backup directory through publication and pruning. Only the private
# staging directory is safe for pathname-based ownership and mode changes.
publish_pre_migrate_snapshot() (
  local target=$1 backups=$2 keep=$3 name=${1##*/} expected
  expected="$(realpath -ms -- "${backups}")" || return 1
  cd -P -- "${backups}" || return 1
  [[ $(pwd -P) == "${expected}" ]] || return 1
  backups=.
  if [[ ${EUID} == 0 && -n ${APP_USER:-} ]]; then
    [[ $(stat -c %u .) == "$(id -u -- "${APP_USER}")" ]] || return 1
  fi
  chown --reference="${backups}" -- "${target}" || return 1
  chmod 600 -- "${target}" || return 1
  if ! ln -T -- "${target}" "${name}" 2>/dev/null; then
    [[ ! -e ${name} && ! -L ${name} ]] || return 1
    copy_pre_migrate_snapshot "${target}" "${name}" || return 1
  fi
  [[ . -ef ${expected} && ! -L ${name} && -s ${name} ]] || return 1
  prune_pre_migrate_snapshots . "${keep}" "${name}" || return 1
  [[ . -ef ${expected} && ! -L ${name} && -f ${name} && -s ${name} ]] || return 1
)

cleanup_build_stage() {
  local dir=${1:-}
  [[ -n ${dir} ]] || return 0
  if compgen -G "${dir}/.vch-pre-migrate/pre-migrate-*.sql.gz" >/dev/null; then
    warn "Retained unpublished pre-migration snapshot in ${dir}/.vch-pre-migrate"
    return 0
  fi
  rm -rf -- "${dir}"
}

publish_pre_migrate_snapshots() (
  local from=$1 backups=$2 keep=$3 path name target stage
  [[ -e ${from} || -L ${from} ]] || return 0
  umask 077
  if ! stage="$(mktemp -d /var/tmp/.vch-publish.XXXXXXXX)"; then
    warn "Could not create publication staging directory; snapshot retained at ${from}"
    return 1
  fi
  trap 'rm -rf -- "${stage}"' EXIT
  # Move the builder's directory itself first so it cannot swap a parent for a symlink.
  if ! mv -T -- "${from}" "${stage}/incoming"; then
    warn "Could not stage pre-migration snapshots; snapshot retained at ${from}"
    return 1
  fi
  if [[ ! -d ${stage}/incoming || -L ${stage}/incoming ]]; then
    trap - EXIT
    warn "Pre-migration snapshot directory is invalid; retained at ${stage}/incoming"
    return 1
  fi
  for path in "${stage}"/incoming/*; do
    name="${path##*/}"
    [[ ${name} =~ ^pre-migrate-[0-9]{8}T[0-9]{6}Z\.sql\.gz$ ]] || continue
    target="${stage}/${name}"
    if ! mv -T -- "${path}" "${target}"; then
      trap - EXIT
      warn "Could not stage pre-migration snapshot ${name}; snapshot retained at ${path}"
      return 1
    fi
    if [[ -L ${target} || ! -f ${target} || ! -s ${target} || $(stat -c %h -- "${target}") != 1 ]]; then
      warn "Discarded an invalid pre-migration snapshot: ${name}"
      return 1
    fi
    if ! publish_pre_migrate_snapshot "${target}" "${backups}" "${keep}"; then
      trap - EXIT
      warn "Could not publish the pre-migration snapshot to ${backups}. Snapshot retained at ${target}"
      return 1
    fi
    log "Database snapshot taken before the migrations: ${backups}/${name}"
  done
)

# The release migration every installation path shares (Docker included): the
# reviewed-migration preflight, a snapshot of a populated database before
# pending migrations change it (a reinstall over a live installation too),
# migrate deploy and seed under one bounded database lock.
apply_release_migrations() (
  cd -- "$1" || return 1
  local args=(--pre-migrate-backup) backups="${BACKUP_DIR:-${APP_DIR}/backups}" snapshots="" status=0 keep
  if [[ ${SKIP_SEED:-0} != 1 ]]; then
    log "Applying migrations and seeding database (admin user, roles, permissions)"
    args+=(--seed)
  fi
  if [[ ${EUID} == 0 && ${SKIP_PRE_BACKUP:-0} != 1 && ${SKIP_PRE_MIGRATE_BACKUP:-false} != true ]]; then
    # backup.mjs creates this directory in the private build tree only when a dump is needed.
    snapshots="${PWD}/.vch-pre-migrate"
  fi
  args+=(--backup-dir "${snapshots:-${backups}}")
  with_install_env as_release_builder node scripts/release-migrate.mjs "${args[@]}" || status=$?
  if [[ -n ${snapshots} ]] && compgen -G "${snapshots}/pre-migrate-*.sql.gz" >/dev/null; then
    keep="$(with_install_env printenv PRE_MIGRATE_BACKUP_KEEP || true)"
    publish_pre_migrate_snapshots "${snapshots}" "${backups}" "${keep}" || return 1
  fi
  return "${status}"
)

[[ ${BASH_SOURCE[0]} == "$0" ]] || return 0
set -euo pipefail

slugify() {
  printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | sed -E 's/[^a-z0-9]+/-/g; s/^-+//; s/-+$//'
}

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${REPO_ROOT}"
APP_NAME="${APP_NAME:-VControlHub}"
APP_SLUG="${APP_SLUG:-$(slugify "${APP_NAME}")}"
[ -n "${APP_SLUG}" ] || APP_SLUG="vcontrolhub"
OUTPUT_DIR="${OUTPUT_DIR:-${REPO_ROOT}/dist}"
APP_VERSION="${APP_VERSION:-$(node -p "require('./package.json').version")}"
suffix=""
case "${1:-}" in
  --prebuilt)
    node -e 'if (process.platform !== "linux" || !process.report.getReport().header.glibcVersionRuntime) { console.error("Prebuilt packages require Linux with glibc"); process.exit(1); }'
    suffix="-linux-$(node -p 'process.arch')-glibc-node$(node -p 'process.versions.node.split(".")[0]')"
    shift ;;
esac
[[ $# == 0 ]] || { echo "Usage: deploy/package.sh [--prebuilt]" >&2; exit 1; }
PACKAGE_ROOT_NAME="${PACKAGE_ROOT_NAME:-${APP_SLUG}-v${APP_VERSION}${suffix}}"
ARCHIVE_NAME="${ARCHIVE_NAME:-${APP_SLUG}-v${APP_VERSION}${suffix}.tar.gz}"
ARCHIVE_PATH="${ARCHIVE_PATH:-${OUTPUT_DIR}/${ARCHIVE_NAME}}"

case "${PACKAGE_ROOT_NAME}" in
  ""|.|-*|/*|*..*|*//*|*/*) printf 'Invalid PACKAGE_ROOT_NAME: %s\n' "${PACKAGE_ROOT_NAME}" >&2; exit 1 ;;
esac

if [ "${CHECK_SYNTAX_ONLY:-0}" = "1" ]; then
  exit 0
fi

mkdir -p "${OUTPUT_DIR}"
if [[ -z ${suffix} ]]; then
  git archive --format=tar --prefix="${PACKAGE_ROOT_NAME}/" HEAD | gzip -n > "${ARCHIVE_PATH}"
else
  # Build the exact archived commit, without local .env files, stale output or
  # any previous archives in dist. Prune only this private copy.
  work="$(mktemp -d)"
  trap 'rm -rf -- "${work}"' EXIT
  release="${work}/${PACKAGE_ROOT_NAME}"
  mkdir -- "${release}"
  git archive --format=tar HEAD | tar -C "${release}" -xf -
  (
    cd "${release}"
    node deploy/check-node-version.mjs
    [[ $(node -p "require('./package.json').version") == "${APP_VERSION}" ]] || { echo "Prebuilt version must match HEAD" >&2; exit 1; }
    export DATABASE_URL=postgresql://build:build@127.0.0.1:1/build NEXT_TELEMETRY_DISABLED=1 VCONTROLHUB_ALLOW_BUILD=1
    npm ci --include=dev --no-audit --no-fund
    npm run prisma:generate
    NODE_ENV=production npm run build
    npm run build:runtime
    npm prune --omit=dev --ignore-scripts --no-audit --no-fund
    npm run prisma:generate
    node -e 'if (!require("@prisma/client").PrismaClient) process.exit(1)'
    rm -rf -- .next/cache node_modules/.cache tsconfig.tsbuildinfo
    prebuilt_manifest write .
  ) >&2
  tar -C "${work}" --owner=0 --group=0 --mode=go-w,a-s -cf - "${PACKAGE_ROOT_NAME}" | gzip -n > "${work}/release.tar.gz"
  mv -- "${work}/release.tar.gz" "${ARCHIVE_PATH}"
fi

printf '%s\n' "${ARCHIVE_PATH}"
