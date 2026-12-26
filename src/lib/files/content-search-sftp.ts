import { normalizeRemotePath, normalizeRemoteRelativePath } from "@/lib/storage";
import { isStorageStagingPath } from "@/lib/storage/staging-paths";
import path from "node:path";
import { prisma } from "@/lib/db";
import { execRemoteCommand } from "@/lib/ssh/client";
import { SSH_CONNECTION_SERVER_SELECT } from "@/lib/ssh/server-connection-select";
import { resolveStorageSshCredentials } from "@/lib/ssh/sftp-credentials";
import { shellQuote } from "@/lib/shell-quote";
import {
  type SearchNode,
  logger,
  type ContentSearchResult,
  MAX_RESULTS,
  type NodeSearchOutcome,
  MAX_SNIPPETS_PER_FILE,
  maxFileSizeBytes,
  SEARCH_TIMEOUT_MS,
  REMOTE_SEARCH_INCLUDES,
  REMOTE_SEARCH_EXCLUDES,
  truncateSnippet,
  sanitizeSearchQuery,
} from "./content-search-rules";

/**
 * Search SFTP storage node by executing `grep -rlF` on the remote server.
 */
export async function searchSftpNode(
  target: SearchNode,
  query: string,
  searchPath: string,
  deletedAmong: (relativePaths: string[]) => Promise<Set<string>> = async () => new Set(),
): Promise<NodeSearchOutcome> {
  const { id: nodeId, name: nodeName, basePath } = target;
  const none: NodeSearchOutcome = { results: [], truncated: false, incomplete: true };
  const sanitizedQuery = sanitizeSearchQuery(query);

  // Use the same endpoint overrides and credentials as other SFTP operations.
  const node = await prisma.storageNode.findUnique({
    where: { id: nodeId, teamId: target.teamId, driver: target.driver, basePath },
    select: {
      id: true,
      name: true,
      basePath: true,
      host: true,
      port: true,
      username: true,
      teamId: true,
      hostKeySha256: true,
      server: { select: SSH_CONNECTION_SERVER_SELECT },
    },
  });

  if (!node || !node.server) {
    logger.warn("SFTP node has no associated server", { nodeId });
    return none;
  }

  // The search runs `grep` over SSH exec. Windows OpenSSH sessions default to
  // cmd/PowerShell with no grep — attempting it burned an exec round-trip and
  // logged an error per search. Skip explicitly until a PowerShell/Select-String
  // backend exists; filename search (the files page) still covers these nodes.
  if (node.server.operatingSystem === "WINDOWS") {
    logger.info("SFTP content search skipped: Windows node has no grep", { nodeId });
    return none;
  }

  const sshParams = resolveStorageSshCredentials(node);

  const remoteRoot = normalizeRemotePath(basePath);
  const remoteSearchPath = path.posix.join(remoteRoot, searchPath);

  // Use grep -r (recursive) -F (fixed string, no regex) -I (skip binary)
  // -l (list filenames only) --include to limit file types
  // Then for each matching file, grep -n to get line numbers + content
  // grep follows a symlink given as its starting point, so a link inside the
  // node pointing elsewhere would be searched (and its lines returned). The
  // physical (symlink-free) search path must be exactly the physical node
  // root joined with the requested path — the storage containment rule (see
  // remote-containment.ts): no link hop below the root, which also keeps a
  // path grant from reaching a sibling through a link. Recursion itself
  // (grep -r) does not follow links below the starting point.
  const containment = [
    `root=$(cd -P -- ${shellQuote(remoteRoot)} 2>/dev/null && pwd -P) || exit 2`,
    `target=$(cd -P -- ${shellQuote(remoteSearchPath)} 2>/dev/null && pwd -P) || exit 2`,
    `expected="\${root%/}"${searchPath ? shellQuote(`/${searchPath}`) : ""}`,
    '[ "$target" = "${expected:-/}" ] || exit 3',
  ].join("\n");
  // NUL separates complete names, even when a file contains a newline. Base64
  // carries this list through both SSH and the Agent's text result store.
  const grepCmd = `${containment}\ngrep -rFIlZ ${REMOTE_SEARCH_INCLUDES} ${REMOTE_SEARCH_EXCLUDES} --max-count=${MAX_SNIPPETS_PER_FILE} -- ${shellQuote(sanitizedQuery)} ${shellQuote(remoteSearchPath)} 2>/dev/null | head -z -n ${MAX_RESULTS + 1} | base64`;

  logger.debug("Remote content search", { nodeId, remoteSearchPath, query: sanitizedQuery });

  try {
    const result = await execRemoteCommand({
      ...sshParams,
      command: grepCmd,
      timeout: SEARCH_TIMEOUT_MS,
    });

    if (result.exitCode === 3) {
      logger.warn("SFTP content search rejected: search path resolves outside the node root", { nodeId, searchPath });
      return none;
    }
    if (result.exitCode !== 0 && result.exitCode !== 1) {
      // exit code 1 = no matches (normal), other = error
      logger.error("Remote grep failed", undefined, {
        nodeId,
        exitCode: result.exitCode,
        stderr: result.stderr,
      });
      return none;
    }

    // One file past the cap tells that the listing was cut.
    const listing = new TextDecoder("utf-8", { fatal: true }).decode(Buffer.from(result.stdout, "base64"));
    const listed = listing.split("\0").slice(0, -1);
    const truncated = listed.length > MAX_RESULTS;
    const rootPrefix = remoteRoot.endsWith("/") ? remoteRoot : remoteRoot + "/";
    const searchPrefix = remoteSearchPath.endsWith("/") ? remoteSearchPath : remoteSearchPath + "/";
    const matchedFiles = listed.slice(0, MAX_RESULTS).filter((filePath) => {
      if (!filePath.startsWith(searchPrefix) || /[\r\n]/.test(filePath)) return false;
      const relative = filePath.slice(rootPrefix.length);
      try {
        return normalizeRemoteRelativePath(relative) === relative && !isStorageStagingPath(relative);
      } catch {
        return false;
      }
    });

    if (matchedFiles.length === 0) return { results: [], truncated };

    // Drop recycle-bin matches before fetching snippets over SSH so deleted
    // files are neither read again nor surfaced in the batch command.
    const deletedSet = await deletedAmong(matchedFiles.map((filePath) => filePath.slice(rootPrefix.length)));
    const liveMatchedFiles = deletedSet.size > 0
      ? matchedFiles.filter((filePath) => !deletedSet.has(filePath.slice(rootPrefix.length)))
      : matchedFiles;
    if (liveMatchedFiles.length === 0) return { results: [], truncated };

    // Fetch all matching lines in one SSH round trip.
    const results: ContentSearchResult[] = [];
    const batch = liveMatchedFiles;

    if (batch.length > 0) {
      // --label and -H attribute each match on stdin to the file in the batch.
      // The listing and snippet reads run in different SSH commands. Read only from
      // an open descriptor whose kernel-reported location still matches the requested name.
      const limit = maxFileSizeBytes();
      const snippetCmd = `${containment}\nfor f in ${batch.map(shellQuote).join(" ")}; do
        [ -f "$f" ] || continue
        ( exec 3< "$f" || exit; [ -f /proc/self/fd/3 ] && [ "$(readlink -n /proc/self/fd/3 && printf .)" = "\${root%/}/\${f#${shellQuote(rootPrefix)}}." ] || exit
          [ "$(stat -Lc %s /proc/self/fd/3)" -le ${limit} ] || exit
          head -c ${limit} <&3 | grep -HnIFZ --label="$f" --max-count=${MAX_SNIPPETS_PER_FILE} -- ${shellQuote(sanitizedQuery)} )
      done 2>/dev/null | base64`;
      let snippetLines: string[] = [];
      try {
        const snippetResult = await execRemoteCommand({
          ...sshParams,
          command: snippetCmd,
          timeout: 15_000,
        });
        snippetLines = Buffer.from(snippetResult.stdout, "base64").toString("utf8").split("\n");
      } catch {
        // Whole-batch transport failure: report nothing rather than
        // falling back to the per-file exec storm.
        return none;
      }

      for (const filePath of batch) {
        const linePrefix = `${filePath}\0`;
        const snippets: string[] = [];
        const lineNumbers: number[] = [];
        for (const line of snippetLines) {
          if (!line.startsWith(linePrefix)) continue;
          const numbered = line.slice(linePrefix.length);
          const prefix = /^[1-9]\d*:/.exec(numbered)?.[0];
          if (!prefix) continue;
          lineNumbers.push(Number.parseInt(prefix, 10));
          snippets.push(truncateSnippet(numbered.slice(prefix.length)));
          if (snippets.length === MAX_SNIPPETS_PER_FILE) break;
        }

        if (snippets.length > 0) {
          results.push({
            filePath,
            relativePath: filePath.slice(rootPrefix.length),
            nodeId, nodeName, nodeDriver: target.driver,
            snippets, lineNumbers,
          });
        }
      }
    }

    return { results, truncated };
  } catch (err) {
    logger.error("SFTP content search SSH error", err, { nodeId });
    return none;
  }
}
