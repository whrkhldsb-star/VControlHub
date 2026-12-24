// @vitest-environment node
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { createGzip } from "node:zlib";
import { expect, it } from "vitest";

const run = promisify(execFile);
const integrity = pathToFileURL(path.resolve("scripts/lib/backup-file-integrity.mjs")).href;

it("reads the index of a drive that is not local without keeping it, so a large media library fits the backup's memory", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "vch-remote-index-"));
  try {
    const dump = path.join(dir, "database.sql.gz");
    const gzip = createGzip({ level: 1 });
    const written = pipeline(gzip, createWriteStream(dump));
    const write = async (text: string) => { if (!gzip.write(text)) await once(gzip, "drain"); };
    await write('COPY public."StorageNode" (id, driver, "basePath") FROM stdin;\nmedia\tSFTP\t/srv/media\n\\.\n');
    await write('COPY public.file_entries ("storageNodeId", "relativePath", "entryType", "isDeleted", "deleteBatchId", size, "checksumSha256") FROM stdin;\n');
    for (let batch = 0; batch < 200_000; batch += 10_000) {
      await write(Array.from({ length: 10_000 }, (_, j) => `media\tshows/season-${j % 40}/episode-${batch + j}.mkv\tFILE\tf\t\\N\t${1_000_000 + batch + j}\t\\N\n`).join(""));
    }
    await write("\\.\n-- PostgreSQL database dump complete\n");
    gzip.end();
    await written;
    // Each row kept took about 450 bytes: these do not fit in a 48 MiB heap, the nightly backup's 512 MiB held some 900,000.
    const program = `const { expectedArchiveFiles } = await import(${JSON.stringify(integrity)});
const { expected } = await expectedArchiveFiles(process.argv[1], {}, process.argv[2], [], process.argv[2], (base) => base);
process.stdout.write(String(expected.size));`;
    const { stdout } = await run(process.execPath, ["--max-old-space-size=48", "--input-type=module", "-e", program, dump, dir]);
    expect(stdout).toBe("0");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}, 120_000);
