import { readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
});

describe("P2-1: deploy.sh privilege boundary", () => {
	it("locks down promoted artifacts, drops privileges for the gateway probe, and verifies smoke-test ownership", async () => {
		const script = await readFile(path.resolve("deploy.sh"), "utf8");
		expect(script).toContain('chown -R root:root "$APP_DIR/dist" "$APP_DIR/node_modules"');
		// The gateway probe runs through the shared helper, which drops to the service account under root.
		expect(script).toContain('run_ssh_gateway_probe "$APP_DIR" "$probe_user" NODE_ENV=');
		expect(await readFile(path.resolve("deploy/lib/common.sh"), "utf8")).toContain('runuser -u "${user}" -- "${probe[@]}"');
		expect(script).toContain('require_maintenance_path "$APP_DIR/deploy/lib/common.sh"');
		expect(script).toContain('smoke_script="$APP_DIR/deploy/smoke-test.sh"');
		expect(script).not.toContain('bash "$stage_dir/deploy/smoke-test.sh"');
	});
});
