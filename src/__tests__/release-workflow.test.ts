import { readFile } from "node:fs/promises";
import path from "node:path";

import { describe, expect, it } from "vitest";

describe("release workflow", () => {
  it("pins both Go jobs, uses Bash on Windows, and stamps the unsigned native preview", async () => {
    const [ci, release] = await Promise.all(["ci", "release"].map(name =>
      readFile(path.resolve(process.cwd(), ".github/workflows", name + ".yml"), "utf8"),
    ));
    expect(ci!.match(/go-version-file: agent-files\/go.mod/g)).toHaveLength(2);
    expect(ci).toMatch(/runs-on: windows-latest[\s\S]*?Test native Go Agents[^\n]*\n\s+shell: bash/);
    expect(release).toContain("persist-credentials: false");
    expect(release).toContain("go-version-file: agent-files/go.mod");
    expect(release).toContain('-ldflags "-s -w -X main.version=${GITHUB_REF_NAME#v}"');
    expect(release).toMatch(/vch-agent-\*.*unsigned preview.*vch-files-\*.*offline Ed25519/);
  });

  it("writes a portable checksum containing only the archive basename", async () => {
    const workflow = await readFile(
      path.resolve(process.cwd(), ".github/workflows/release.yml"),
      "utf8",
    );

    expect(workflow).toContain(
      '(cd dist && sha256sum "vcontrolhub-${GITHUB_REF_NAME}.tar.gz" > "vcontrolhub-${GITHUB_REF_NAME}.tar.gz.sha256")',
    );
    expect(workflow).not.toContain(
      'sha256sum "dist/vcontrolhub-${GITHUB_REF_NAME}.tar.gz"',
    );
  });
});
