import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("@dokploy/server/db", () => ({ db: {} }));

import { createFile } from "@dokploy/server/utils/docker/utils";

const canLink = (() => {
	if (process.platform === "win32") return false;
	return typeof fs.constants.O_NOFOLLOW === "number";
})();

// T-23087: createFile (local mounts) used to check the path and then write
// through it; the file is now opened with O_NOFOLLOW.
describe("createFile does not follow a link in the last component", () => {
	(canLink ? it : it.skip)(
		"refuses a link as the last component and leaves its target alone (the open itself is O_NOFOLLOW, so a link swapped in after the check is refused too)",
		async () => {
			const root = fs.mkdtempSync(path.join(os.tmpdir(), "dokploy-nofollow-"));
			const files = path.join(root, "files");
			const outside = path.join(root, "outside.txt");
			fs.mkdirSync(files);
			fs.writeFileSync(outside, "keep");
			fs.symlinkSync(outside, path.join(files, "link.cfg"));

			await expect(createFile(files, "link.cfg", "pwned")).rejects.toThrow();
			expect(fs.readFileSync(outside, "utf8")).toBe("keep");
		},
	);

	it("still writes and overwrites a plain file", async () => {
		const root = fs.mkdtempSync(path.join(os.tmpdir(), "dokploy-nofollow-"));
		const files = path.join(root, "files");
		await createFile(files, "a/b.cfg", "one");
		await createFile(files, "a/b.cfg", "two");
		expect(fs.readFileSync(path.join(files, "a/b.cfg"), "utf8")).toBe("two");
	});
});
