import { beforeEach, describe, expect, it, vi } from "vitest";

const { prismaMock } = vi.hoisted(() => ({
  prismaMock: {
    $transaction: vi.fn(),
    syncJob: {
      findMany: vi.fn(),
      findFirst: vi.fn(),
      create: vi.fn(),
      updateMany: vi.fn(),
    },
    storageNode: { findMany: vi.fn(async () => []) },
    server: {
      findMany: vi.fn(),
    },
  },
}));

vi.mock("@/lib/db", () => ({ prisma: prismaMock }));

import { buildRsyncCommand, buildSyncGateScript, buildTarSyncCommand, getSyncTempKeyPath } from "@/lib/sync/service-commands";
import { shellQuote } from "@/lib/shell-quote";
import { utils } from "ssh2";

import { generateEd25519KeyPair } from "@/test/helpers/ssh-keygen";
import { encryptSshKeyPassphrase, encryptSshPrivateKey } from "@/lib/ssh/ssh-key-crypto";
import { decryptSyncTargetCredentials } from "@/lib/sync/service-credentials";
import {
  createSyncJob,
  getSyncJob,
  getSyncJobForExecution,
  listSyncJobs,
  updateSyncJob,
} from "@/lib/sync/service-crud";
import { assertSyncRemoteSucceeded } from "@/lib/sync/service-runtime";

beforeEach(() => {
  vi.clearAllMocks();
  prismaMock.$transaction.mockImplementation(work => work(prismaMock));
});

describe("sync job listing", () => {
  it("bounds SyncJob list queries so task-center style surfaces cannot hydrate unbounded rows", async () => {
    prismaMock.syncJob.findMany.mockResolvedValueOnce([]);

    await listSyncJobs();

    expect(prismaMock.syncJob.findMany).toHaveBeenCalledWith(expect.objectContaining({
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: 200,
    }));
  });
});

describe("sync job team scope", () => {
  it("quarantines null-team jobs from a caller with no current team", async () => {
    // A sync job hydrates both servers with their SSH keys and can be executed
    // on demand, so a null teamId is legacy data only a global manager may read.
    prismaMock.syncJob.findMany.mockResolvedValueOnce([]);

    await listSyncJobs({ userId: "u1", roles: ["operator"], currentTeamId: null });

    expect(prismaMock.syncJob.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ AND: { id: { in: [] } } }),
      }),
    );
  });

  it("scopes list queries to the caller's current team", async () => {
    prismaMock.syncJob.findMany.mockResolvedValueOnce([]);

    await listSyncJobs({ userId: "u1", roles: ["operator"], currentTeamId: "team-1" });

    expect(prismaMock.syncJob.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ teamId: "team-1", sourceServer: expect.any(Object), targetServer: expect.any(Object) }) }),
    );
  });
});

describe("createSyncJob team scope", () => {
  const baseInput = {
    name: "team-sync",
    sourceServerId: "srv-a",
    sourcePath: "/data/a",
    targetServerId: "srv-b",
    targetPath: "/data/b",
    session: {
      userId: "u1",
      roles: ["operator"] as ("operator")[],
      currentTeamId: "team-1",
    },
  };

  it("rejects source/target servers outside the caller's explicit team", async () => {
    prismaMock.server.findMany.mockResolvedValueOnce([{ id: "srv-a" }]); // missing srv-b

    await expect(createSyncJob(baseInput)).rejects.toThrow(
      /outside your team scope|not found/,
    );
    expect(prismaMock.syncJob.create).not.toHaveBeenCalled();
    expect(prismaMock.server.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          id: { in: ["srv-a", "srv-b"] },
          AND: expect.arrayContaining([{ teamId: "team-1" }]),
        }),
      }),
    );
  });

  it("stamps teamId and creates when both servers are in scope", async () => {
    prismaMock.server.findMany.mockResolvedValueOnce([{ id: "srv-a" }, { id: "srv-b" }]);
    prismaMock.syncJob.create.mockResolvedValueOnce({
      id: "job-1",
      ...baseInput,
      teamId: "team-1",
      sourceServer: { id: "srv-a", name: "A", host: "a" },
      targetServer: { id: "srv-b", name: "B", host: "b" },
    });

    const job = await createSyncJob(baseInput);

    expect(job.id).toBe("job-1");
    expect(prismaMock.syncJob.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          sourceServerId: "srv-a",
          targetServerId: "srv-b",
          teamId: "team-1",
          createdBy: "u1",
        }),
      }),
    );
  });

  it("rejects identical source/target server+path endpoints", async () => {
    await expect(
      createSyncJob({
        ...baseInput,
        sourceServerId: "srv-a",
        targetServerId: "srv-a",
        sourcePath: "/data/share/",
        targetPath: "/data/share",
      }),
    ).rejects.toThrow(/不能相同|must differ/i);
    expect(prismaMock.server.findMany).not.toHaveBeenCalled();
    expect(prismaMock.syncJob.create).not.toHaveBeenCalled();
  });
});

describe("updateSyncJob ownership CAS", () => {
  it("pins the original teamId in the atomic update", async () => {
    const existing = {
      id: "job-1",
      teamId: "team-1",
      syncType: "MIRROR",
      deleteOrphans: false,
      sourceServerId: "srv-a",
      targetServerId: "srv-b",
      sourcePath: "/data/source",
      targetPath: "/data/target",
    };
    prismaMock.syncJob.findFirst
      .mockResolvedValueOnce(existing)
      .mockResolvedValueOnce({ ...existing, name: "renamed" });
    // The editor reaches both of the job's servers.
    prismaMock.server.findMany.mockResolvedValueOnce([{ id: "srv-a" }, { id: "srv-b" }]);
    prismaMock.syncJob.updateMany.mockResolvedValueOnce({ count: 1 });

    await updateSyncJob(
      "job-1",
      { name: "renamed" },
      { userId: "u1", roles: ["operator"], currentTeamId: "team-1" },
    );

    expect(prismaMock.syncJob.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: "job-1", teamId: "team-1", sourcePath: "/data/source", targetPath: "/data/target" }),
        data: { name: "renamed" },
      }),
    );
  });

  it("returns NotFound when ownership changes before the atomic update", async () => {
    prismaMock.syncJob.findFirst.mockResolvedValueOnce({
      id: "job-1",
      teamId: "team-1",
      syncType: "MIRROR",
      deleteOrphans: false,
      sourceServerId: "srv-a",
      targetServerId: "srv-b",
      sourcePath: "/data/source",
      targetPath: "/data/target",
    });
    prismaMock.server.findMany.mockResolvedValueOnce([{ id: "srv-a" }, { id: "srv-b" }]);
    prismaMock.syncJob.updateMany.mockResolvedValueOnce({ count: 0 });
    prismaMock.syncJob.findFirst.mockResolvedValueOnce(null);

    await expect(updateSyncJob(
      "job-1",
      { name: "renamed" },
      { userId: "u1", roles: ["operator"], currentTeamId: "team-1" },
    )).rejects.toMatchObject({ name: "NotFoundError", status: 404 });
  });

  it("refuses a patch that collapses both endpoints onto the same path", async () => {
    // createSyncJob rejects this shape; a PATCH must not be a way around it. On
    // one server with the same path and deleteOrphans, the tar fallback wipes the
    // target directory while `tar cf -` is still streaming from it.
    prismaMock.syncJob.findFirst.mockResolvedValueOnce({
      id: "job-1",
      teamId: "team-1",
      syncType: "MIRROR",
      deleteOrphans: true,
      sourceServerId: "srv-a",
      targetServerId: "srv-a",
      sourcePath: "/data/source",
      targetPath: "/data/target",
    });
    prismaMock.server.findMany.mockResolvedValueOnce([{ id: "srv-a" }]);

    await expect(updateSyncJob(
      "job-1",
      { targetPath: "/data/source/" },
      { userId: "u1", roles: ["operator"], currentTeamId: "team-1" },
    )).rejects.toMatchObject({ name: "ValidationError", status: 400 });
    expect(prismaMock.syncJob.updateMany).not.toHaveBeenCalled();
  });
});

describe("sync service command helpers", () => {
  it("quotes arbitrary shell values as a single POSIX token", () => {
    expect(shellQuote("simple")).toBe("'simple'");
    expect(shellQuote("a'b c; rm -rf /")).toBe("'a'\\''b c; rm -rf /'");
  });

  it("uses deterministic safe temporary key paths without exposing raw job ids", () => {
    expect(getSyncTempKeyPath("job/../../bad id", "rsync")).toBe("/tmp/app-sync-rsync-job_______bad_id");
  });

  it("credential mode: builds rsync commands that use the pre-written target key and clean it up", () => {
    const command = buildRsyncCommand({
      auth: "credential",
      flags: ["-avz", "--stats"],
      sourcePath: "/srv/source path/it's ok",
      targetPath: "/srv/target path",
      targetUser: "deploy",
      targetHost: "2001:db8::10",
      targetPort: 2222,
      keyPath: "/tmp/app-sync-rsync-job_1",
    });

    expect(command).toContain("trap 'rm -f -- ");
    expect(command).toContain("rsync -avz --stats -s -e ");
    // rsync splits -e on whitespace and execs it, so nothing inside may be
    // shell-quoted: `-i '/tmp/k'` would reach ssh with the quotes attached and
    // the key would be ignored ("Identity file not accessible").
    expect(command).toContain(
      '-e "ssh -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/dev/null -p 2222 -i /tmp/app-sync-rsync-job_1"',
    );
    expect(command).toContain("deploy@[2001:db8::10]:");
    expect(command).not.toContain("TEST_KEY_PLACEHOLDER");
  });

  it("credential mode: passes the sshpass password through the environment of rsync itself", () => {
    const command = buildRsyncCommand({
      auth: "credential",
      flags: ["-avz"],
      sourcePath: "/src",
      targetPath: "/dst",
      targetUser: "deploy",
      targetHost: "example.com",
      targetPort: 22,
      passwordEnvPath: "/tmp/app-sync-env-job1",
    });

    // The password is sourced from a 0600 file (A4-08), never written into the
    // script, and inside -e it would be exec'd as a program name.
    expect(command).toContain(". '/tmp/app-sync-env-job1' && export SSHPASS && rsync -avz");
    expect(command).toContain('-e "sshpass -e ssh -o StrictHostKeyChecking=accept-new');
    // BatchMode would stop ssh from asking for the password sshpass supplies.
    expect(command).not.toContain("BatchMode");
    expect(command).not.toContain("SSHPASS=");
    expect(command).toContain("rm -f -- '/tmp/app-sync-env-job1'");
  });

  it("credential mode: exports the sshpass password once for every ssh leg of the tar fallback", () => {
    const command = buildTarSyncCommand({
      auth: "credential",
      sourcePath: "/src",
      targetPath: "/dst",
      targetUser: "deploy",
      targetHost: "example.com",
      targetPort: 22,
      passwordEnvPath: "/tmp/app-sync-env-job1",
      deleteOrphans: false,
    });

    expect(command).toContain(". '/tmp/app-sync-env-job1' && export SSHPASS\n");
    expect(command).toContain("| sshpass -e ssh ");
    expect(command).not.toContain("SSHPASS=");
    expect(command.match(/export SSHPASS/g)).toHaveLength(1);
  });

  it("credential mode: builds tar fallback commands with key cleanup and a staged target replacement", () => {
    const command = buildTarSyncCommand({
      auth: "credential",
      sourcePath: "/srv/source; nope",
      targetPath: "/srv/target path",
      targetUser: "root",
      targetHost: "example.com",
      targetPort: 22,
      keyPath: "/tmp/app-sync-tar-job_2",
      deleteOrphans: true,
    });

    expect(command).toContain("trap 'rm -f -- ");
    expect(command).toContain(".vch-sync-prev-sync");
    expect(command).toContain("tar cf - -C ");
    expect(command).toContain("root@example.com");
    expect(command).not.toContain("vch-sync tar-");
  });

  it("credential mode: keeps a hostile target path out of the target host's shell", () => {
    const command = buildRsyncCommand({
      auth: "credential",
      flags: ["-av"],
      sourcePath: "/srv/source",
      targetPath: "/tmp/x;id>/tmp/pwned;$(touch /tmp/pwned)",
      targetUser: "deploy",
      targetHost: "example.com",
      targetPort: 22,
      keyPath: "/tmp/app-sync-rsync-job_1",
    });
    // --protect-args: rsync sends the remote path over its own protocol instead
    // of the target's login shell (older rsync passed it unescaped).
    expect(command).toContain(" -s -e ");
    // The source shell sees the whole user@host:path inside one single-quoted word.
    expect(command).toContain("'deploy@example.com:/tmp/x;id>/tmp/pwned;$(touch /tmp/pwned)/'");
  });

  it("one-time key mode: builds rsync commands that use the run's key file and clean it up", () => {
    const command = buildRsyncCommand({
      auth: "one-time-key",
      flags: ["-avz", "--stats"],
      sourcePath: "/srv/source path/it's ok",
      targetUser: "deploy",
      targetHost: "2001:db8::10",
      targetPort: 2222,
      keyPath: "/tmp/app-sync-rsync-job_1",
    });

    expect(command).toContain("trap 'rm -f -- ");
    expect(command).toContain("unset RSYNC_PROTECT_ARGS; rsync -avz --stats -e ");
    // rsync splits -e on whitespace and execs it, so nothing inside may be
    // shell-quoted: `-i '/tmp/k'` would reach ssh with the quotes attached and
    // the key would be ignored ("Identity file not accessible"). Only that key
    // is offered, never the source user's own keys or agent.
    expect(command).toContain(
      '-e "ssh -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/dev/null -o BatchMode=yes -p 2222 -o IdentitiesOnly=yes -i /tmp/app-sync-rsync-job_1"',
    );
    expect(command).toContain("'deploy@[2001:db8::10]:.'");
    expect(command).not.toContain("TEST_KEY_PLACEHOLDER");
  });

  it("one-time key mode: never carries a password to the source host", () => {
    // In credential mode the target's password goes to the source as SSHPASS='…'
    // for sshpass; with a one-time key the source only ever gets that key.
    const rsync = buildRsyncCommand({ auth: "one-time-key", flags: ["-avz"], sourcePath: "/src", targetUser: "deploy", targetHost: "example.com", targetPort: 22, keyPath: "/tmp/app-sync-rsync-job1" });
    const tar = buildTarSyncCommand({ auth: "one-time-key", sourcePath: "/src", targetUser: "deploy", targetHost: "example.com", targetPort: 22, keyPath: "/tmp/app-sync-tar-job1" });
    for (const command of [rsync, tar]) {
      expect(command).not.toMatch(/sshpass|SSHPASS/);
    }
  });

  it("refuses a transport path that rsync could not carry unquoted", () => {
    expect(() =>
      buildRsyncCommand({
        auth: "one-time-key",
        flags: ["-avz"],
        sourcePath: "/src",
        targetUser: "deploy",
        targetHost: "example.com",
        targetPort: 22,
        keyPath: "/tmp/key'; rm -rf /",
      }),
    ).toThrow("不安全的 SSH 传输路径");
  });

  it("one-time key mode: builds tar fallback commands with key cleanup that only name the gate's phases on the target", () => {
    const command = buildTarSyncCommand({
      auth: "one-time-key",
      sourcePath: "/srv/source; nope",
      targetUser: "root",
      targetHost: "example.com",
      targetPort: 22,
      keyPath: "/tmp/app-sync-tar-job_2",
    });

    expect(command).toContain("trap 'rm -f -- ");
    // Behaviour (staging, status propagation, untouched target on failure) is
    // exercised on real files in __tests__/tar-sync-fault-injection.test.ts.
    expect(command).toContain("tar cf - -C '/srv/source; nope' .");
    expect(command).toContain("'root@example.com' 'vch-sync tar-receive'");
    expect(command).toContain("'root@example.com' 'vch-sync tar-commit'");
    expect(command).toContain("'root@example.com' 'vch-sync tar-abort'");
    // What happens on the target is fixed in the key's gate, not sent from here.
    expect(command).not.toContain(".vch-sync-");
    expect(command).not.toContain("TEST_KEY_PLACEHOLDER");
  });

  it("ends the rsync options before the paths, and keeps a relative source from being read as an option or a host", () => {
    // A source such as "--rsync-path=..." or "evil.example:/data" made the source host run a command or connect out.
    const build = (sourcePath: string) => buildRsyncCommand({
      auth: "one-time-key",
      flags: ["-av"],
      sourcePath,
      targetUser: "deploy",
      targetHost: "example.com",
      targetPort: 22,
      keyPath: "/tmp/app-sync-rsync-job_1",
    });
    expect(build("/srv/source")).toContain(" -- '/srv/source/' 'deploy@example.com:.'");
    expect(build("/")).toContain(" -- '/' 'deploy@example.com:.'");
    expect(build("///")).toContain(" -- '/' 'deploy@example.com:.'");
    expect(build("--rsync-path=/bin/sh -c id")).toContain(" -- './--rsync-path=/bin/sh -c id/' ");
    expect(build("evil.example:/data")).toContain(" -- './evil.example:/data/' ");
    const credential = buildRsyncCommand({ auth: "credential", flags: ["-av"], sourcePath: "--rsync-path=/bin/sh -c id", targetPath: "/srv/target", targetUser: "deploy", targetHost: "example.com", targetPort: 22 });
    expect(credential).toContain(" -- './--rsync-path=/bin/sh -c id/' 'deploy@example.com:/srv/target/'");
  });

  it("one-time key mode: keeps a hostile target path out of every shell: the gate holds it as one quoted word", () => {
    const hostile = "/tmp/x;id>/tmp/pwned;$(touch /tmp/pwned)";
    // The source never names the target path; the gate fixes the destination.
    // Its behaviour is exercised in __tests__/one-time-key.test.ts.
    const gate = buildSyncGateScript({ mode: "rsync", targetPath: hostile, allowDelete: false });
    expect(gate).toContain(`exec rsync --server $vch_opts . ${shellQuote(`${hostile}/`)}`);
    const tarGate = buildSyncGateScript({ mode: "tar", targetPath: hostile, allowDelete: true, jobId: "job-1" });
    expect(tarGate).toContain(shellQuote(hostile));
    expect(tarGate).toContain(".vch-sync-prev-job-1");
  });

  it.each(["one-time-key", "credential"] as const)("uses the exact pinned known_hosts file for the real rsync and tar SSH connection (%s)", (auth) => {
    const common = {
      sourcePath: "/src", targetUser: "deploy", targetHost: "example.com", targetPort: 2222,
      hostKeySha256: "SHA256:abc", jobId: "job-1",
    };
    const rsync = auth === "one-time-key"
      ? buildRsyncCommand({ ...common, auth, flags: ["-avz"] })
      : buildRsyncCommand({ ...common, auth, targetPath: "/dst", flags: ["-avz"] });
    const tar = auth === "one-time-key"
      ? buildTarSyncCommand({ ...common, auth })
      : buildTarSyncCommand({ ...common, auth, targetPath: "/dst", deleteOrphans: false });
    for (const command of [rsync, tar]) {
      expect(command).toContain("StrictHostKeyChecking=yes");
      expect(command).not.toContain("StrictHostKeyChecking=accept-new");
      expect(command).toContain("/tmp/app-sync-known_hosts-job-1");
    }
    // rsync hands the -e tokens straight to ssh: a quoted file name would be
    // missing, and StrictHostKeyChecking=yes then aborts the whole transfer.
    expect(rsync).toContain("UserKnownHostsFile=/tmp/app-sync-known_hosts-job-1 ");
    expect(rsync).not.toContain("UserKnownHostsFile='");
    // The tar fallback is read by a remote shell, which consumes the quotes.
    expect(tar).toContain("UserKnownHostsFile='/tmp/app-sync-known_hosts-job-1'");
  });

  it("rejects unsafe SSH users and hosts before building commands", () => {
    expect(() =>
      buildRsyncCommand({
        auth: "credential",
        flags: ["-avz"],
        sourcePath: "/src",
        targetPath: "/dst",
        targetUser: "deploy;rm -rf /",
        targetHost: "example.com",
        targetPort: 22,
      }),
    ).toThrow("不安全的 SSH 用户名");

    expect(() =>
      buildTarSyncCommand({
        auth: "one-time-key",
        sourcePath: "/src",
        targetUser: "root",
        targetHost: "-oProxyCommand=sh",
        targetPort: 22,
      }),
    ).toThrow("不安全的 SSH 主机");
  });

  it("uses unbracketed IPv6 addresses for raw ssh tar fallback targets", () => {
    const command = buildTarSyncCommand({
      auth: "credential",
      sourcePath: "/src",
      targetPath: "/dst",
      targetUser: "root",
      targetHost: "2001:db8::10",
      targetPort: 22,
      deleteOrphans: false,
    });

    expect(command).toContain("'root@2001:db8::10'");
    expect(command).not.toContain("root@[2001:db8::10]");
  });
  it("rejects invalid SSH ports before interpolation", () => {
    expect(() =>
      buildRsyncCommand({
        auth: "one-time-key",
        flags: ["-avz"],
        sourcePath: "/src",
        targetUser: "deploy",
        targetHost: "example.com",
        targetPort: 0,
      }),
    ).toThrow("不安全的 SSH 端口");

    expect(() =>
      buildTarSyncCommand({
        auth: "credential",
        sourcePath: "/src",
        targetPath: "/dst",
        targetUser: "deploy",
        targetHost: "example.com",
        targetPort: 65536,
        deleteOrphans: false,
      }),
    ).toThrow("不安全的 SSH 端口");
  });

  it("decrypts target credentials once before building remote sync commands", () => {
    const credentials = decryptSyncTargetCredentials({
      teamId: "team-1",
      password: "enc:v1:password-ciphertext",
      sshKey: { teamId: "team-1", privateKey: "enc:v1:key-ciphertext" },
    }, {
      decryptPassword: (value) => (value === "enc:v1:password-ciphertext" ? "plain-password" : value),
      decryptPrivateKey: (value) => (value === "enc:v1:key-ciphertext" ? "PRIVATE KEY" : value),
    });

    expect(credentials.password).toBe("plain-password");
    expect(credentials.privateKey).toBe("PRIVATE KEY");
  });

  it("unlocks a legacy passphrase-protected target key, since rsync on the source VPS runs without a prompt", () => {
    const passphrase = "legacy pass";
    const key = generateEd25519KeyPair({ passphrase, cipher: "aes256-cbc", rounds: 4 });
    const credentials = decryptSyncTargetCredentials({
      teamId: "team-1",
      sshKey: { teamId: "team-1", privateKey: encryptSshPrivateKey(key.private), passphrase: encryptSshKeyPassphrase(passphrase) },
    });

    const parsed = utils.parseKey(credentials.privateKey!);
    expect(parsed).not.toBeInstanceOf(Error);
    expect((parsed as { getPublicSSH(): Buffer }).getPublicSSH().equals((utils.parseKey(key.public) as { getPublicSSH(): Buffer }).getPublicSSH())).toBe(true);
  });
});

describe("assertSyncRemoteSucceeded", () => {
  it("allows exit 0 only", () => {
    expect(() =>
      assertSyncRemoteSucceeded({ stdout: "ok", stderr: "", exitCode: 0 }, "rsync"),
    ).not.toThrow();
  });

  it("throws on null exitCode (SSH status missing — false-success guard)", () => {
    expect(() =>
      assertSyncRemoteSucceeded({ stdout: "", stderr: "broken pipe", exitCode: null }, "rsync"),
    ).toThrow(/rsync failed \(SSH connection\/status missing\).*broken pipe/);
    expect(() =>
      assertSyncRemoteSucceeded({ stdout: "", stderr: "", exitCode: null }, "tar sync"),
    ).toThrow(/tar sync failed \(SSH connection\/status missing\)/);
  });

  it("throws on non-zero exit with stderr/stdout detail (false-success guard)", () => {
    expect(() =>
      assertSyncRemoteSucceeded(
        { stdout: "rsync error: some files vanished", stderr: "", exitCode: 23 },
        "rsync",
      ),
    ).toThrow(/rsync failed \(exit 23\).*vanished/);

    expect(() =>
      assertSyncRemoteSucceeded(
        { stdout: "", stderr: "Permission denied", exitCode: 1 },
        "tar sync",
      ),
    ).toThrow(/tar sync failed \(exit 1\).*Permission denied/);
  });
});

describe("sync job credential boundary", () => {
  it("keeps the SSH key out of the row three HTTP routes hand back", async () => {
    prismaMock.syncJob.findFirst.mockResolvedValueOnce(null);

    await getSyncJob("job-1");

    const args = prismaMock.syncJob.findFirst.mock.calls[0]![0] as {
      include: { sourceServer: unknown; targetServer: unknown };
    };
    // `include: { sshKey: true }` here put the stored private key one
    // `NextResponse.json(job)` away from the browser.
    for (const endpoint of [args.include.sourceServer, args.include.targetServer]) {
      expect(endpoint).toEqual({
        select: { id: true, name: true, host: true, username: true },
      });
    }
    expect(JSON.stringify(args.include)).not.toContain("sshKey");
  });

  it("still loads credentials for the execution path", async () => {
    prismaMock.syncJob.findFirst.mockResolvedValueOnce(null);

    await getSyncJobForExecution("job-1");

    expect(prismaMock.syncJob.findFirst).toHaveBeenCalledWith({
      where: { id: "job-1" },
      include: {
        sourceServer: { include: { sshKey: true } },
        targetServer: { include: { sshKey: true } },
      },
    });
  });
});
