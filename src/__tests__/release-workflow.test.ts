import { readFile } from "node:fs/promises";
import path from "node:path";

import { describe, expect, it } from "vitest";

describe("release workflow", () => {
  it("pins both Go jobs, uses Bash on Windows, and stamps the unsigned native preview", async () => {
    const [ci, release] = await Promise.all(["ci", "release"].map(name =>
      readFile(path.resolve(process.cwd(), ".github/workflows", name + ".yml"), "utf8"),
    ));
    // One pinned Go setup step, which the Windows job reuses through its YAML anchor.
    expect(ci!.match(/go-version-file: agent-files\/go.mod/g)).toHaveLength(1);
    expect(ci).toMatch(/- &setup-go\n\s+name: Set up Go\n\s+uses: actions\/setup-go@[0-9a-f]{40} # v\d+\n\s+with:\n\s+go-version-file: agent-files\/go.mod/);
    expect(ci).toMatch(/runs-on: windows-latest[\s\S]*?- \*setup-go\n\s+- name: Test native Go Agents[^\n]*\n\s+shell: bash/);
    expect(release).toContain("persist-credentials: false");
    expect(release).toContain("go-version-file: agent-files/go.mod");
    expect(release).toContain('-ldflags "-s -w -X main.version=${GITHUB_REF_NAME#v}"');
    expect(release).toMatch(/vch-agent-\*.*unsigned preview.*vch-files-\*.*offline Ed25519/);
  });

  it("checks a commit that CI has not found green on main, and only that", async () => {
    const release = await readFile(path.resolve(process.cwd(), ".github/workflows/release.yml"), "utf8");
    // The very commit that is released, not the newest one, and never a run of a pull request or another branch.
    expect(release).toMatch(/workflows\/ci\.yml\/runs" \\\n\s+-f head_sha="\$\(git rev-parse HEAD\)" -f branch=main -f event=push -f status=success/);
    // A question GitHub does not answer counts as "not green".
    expect(release).toContain("--jq .total_count)\" || green=0");
    expect(release).toMatch(/if \[ "\$green" -gt 0 \]; then\n[^\n]*\n\s+else\n\s+npm run verify\n\s+fi/);
    expect(release.indexOf("npm run verify")).toBeLessThan(release.indexOf("gh release create"));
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
