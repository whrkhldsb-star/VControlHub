import { beforeEach, describe, expect, it, vi } from "vitest";

const count = vi.hoisted(() => vi.fn());
vi.mock("@/lib/db", () => ({ prisma: { server: { count } } }));

import { assertWholeOnWindows, losesLinesOnWindows } from "../windows-command-line";

describe("a command Windows would cut at its first line break", () => {
	beforeEach(() => count.mockReset());

	it.each([
		["echo one\necho two", ["WINDOWS"], true],
		["echo one\r\necho two", ["LINUX", "windows"], true],
		['powershell -Command "\nGet-Date\n"', ["WINDOWS"], true],
		// Only blank lines around it: nothing is lost.
		["\r\nGet-Date\r\n\r\n", ["WINDOWS"], false],
		["echo one & echo two", ["WINDOWS"], false],
		["cd /srv\n./deploy.sh", ["LINUX", null, undefined], false],
	])("%j on %j: %s", (command, systems, loses) => {
		expect(losesLinesOnWindows(command, systems)).toBe(loses);
	});

	it("is refused when it is saved for a Windows server, and asks about the servers only when it has to", async () => {
		count.mockResolvedValue(1);
		await expect(assertWholeOnWindows("echo one\necho two", ["a", "b"])).rejects.toMatchObject({ status: 400, message: expect.stringContaining("第一行") });
		expect(count).toHaveBeenCalledWith({ where: { id: { in: ["a", "b"] }, operatingSystem: "WINDOWS" } });
		count.mockClear().mockResolvedValue(0);
		await assertWholeOnWindows("echo one\necho two", ["a"]);
		expect(count).toHaveBeenCalledOnce();
		count.mockClear();
		await assertWholeOnWindows("echo one", ["a"]);
		expect(count).not.toHaveBeenCalled();
	});
});
