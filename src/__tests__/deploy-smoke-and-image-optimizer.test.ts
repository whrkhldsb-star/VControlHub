// @vitest-environment node
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { hasLocalMatch } from "next/dist/shared/lib/match-local-pattern";
import { describe, expect, it } from "vitest";
import nextConfig from "../../next.config";

describe("Shard 6 public and privileged boundaries", () => {
	const bash = process.platform === "win32" ? path.join(process.env.ProgramFiles ?? "C:/Program Files", "Git/bin/bash.exe") : "/bin/bash";
	it.skipIf(!existsSync(bash))("runs the HTTP smoke gate against a localized fixture with a literal chunk URL", async () => {
		const seen: string[] = [];
		const chunk = "/_next/static/chunks/app%20one.js";
		const server = createServer((req, res) => {
			seen.push(req.url ?? "");
			res.setHeader("Content-Security-Policy", "media-src 'self' blob:; frame-src 'self'");
			res.setHeader("X-Content-Type-Options", "nosniff");
			if (req.url === "/api/status") res.end('{"overall":"healthy"}');
			else if (req.url === "/api/users") { res.statusCode = 401; res.end('{"error":"未登录"}'); }
			else if (req.url === "/login") res.end(`<script src="${chunk}"></script>`);
			else if (req.url === "/") { res.statusCode = 307; res.end(); }
			else { res.statusCode = req.url === chunk ? 200 : 404; res.end(); }
		});
		await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
		try {
			const address = server.address();
			if (!address || typeof address === "string") throw Error("fixture did not bind");
			const child = spawn(bash, ["-s"], { env: { ...process.env, SMOKE_PUBLIC_URL: `http://127.0.0.1:${address.port}`, SMOKE_SCOPE: "http", APP_DIR: "/unused", ENV_FILE: "/unused/fixture.env", SMOKE_READY_TIMEOUT_SECONDS: "2" } });
			const finished = new Promise<number | null>((resolve, reject) => { child.on("error", reject); child.on("close", resolve); });
			let output = "";
			child.stdout.on("data", s => { output += s; });
			child.stderr.on("data", s => { output += s; });
			child.stdin.end(readFileSync("deploy/smoke-test.sh", "utf8").replaceAll("\r\n", "\n"));
			expect(await finished, output).toBe(0);
			expect(seen).toContain(chunk);
		} finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
	}, 20_000);
	it("only optimizes immutable build media, never revocable application URLs", () => {
		const patterns = nextConfig.images?.localPatterns;
		expect(hasLocalMatch(patterns, "/_next/static/media/logo.123.png")).toBe(true);
		for (const url of ["/api/images/example/file", "/api/share/example?download=1", "/api/storage/direct-access", "/_next/static/media/logo.123.png?token=example"]) {
			expect(hasLocalMatch(patterns, url)).toBe(false);
		}
	});

	it("runs the secret-sealing release step as a plain Node process and fails it when the database cannot be reached", () => {
		const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/seal-stored-secrets.ts"], {
			env: { ...process.env, DATABASE_URL: "postgresql://invalid@127.0.0.1:1/not_used", ENCRYPTION_KEY: "" },
			encoding: "utf8", timeout: 30_000,
		});
		expect(result.status).toBe(1);
		expect(result.stderr).toContain("[seal-stored-secrets]");
	}, 40_000);

	it("hot deploy uses a protected unit template and snapshots builder output before stopping services", () => {
		const script = readFileSync("deploy.sh", "utf8");
		expect(script).toContain('ARIA2_TEMPLATE="$DEPLOY_SCRIPT_DIR/deploy/systemd/');
		expect(script).toContain('require_maintenance_path "$ARIA2_TEMPLATE"');
		expect(script).not.toContain('source "$probe_env"');
		expect(script).toContain('mv -T "$rollback_dir/candidate/$artifact" "$APP_DIR/$artifact"');
		expect(script.indexOf('mkdir -m 750 "$rollback_dir/candidate/.next/cache"')).toBeLessThan(script.indexOf("\nservice_stopped=1"));
		expect(script).not.toContain('rm -rf "$APP_DIR/.next/cache/webpack"');
	});

	it("passes discovered chunk paths as a single URL argument and uses a private API response file", () => {
		const script = readFileSync("deploy/smoke-test.sh", "utf8");
		expect(script).not.toMatch(/\beval\s|\/tmp\/vch-smoke-api-users/);
		expect(script).toContain('http_status "${PROXY_PUBLIC_URL}${first_js}" 200');
		expect(script).toContain('smoke_tmp="$(mktemp -d)"');
	});
});
