import { execFileSync, spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execAsyncStream } from "@dokploy/server/utils/process/execAsync";
import { restoreVolume } from "@dokploy/server/utils/volume-backups/restore";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ paths: vi.fn() }));

vi.mock("@dokploy/server", () => ({
	findApplicationById: vi.fn().mockResolvedValue({ appName: "test-app" }),
	findComposeById: vi.fn().mockResolvedValue({
		appName: "test-compose",
		composeType: "docker-compose",
	}),
	findDestinationById: vi.fn().mockResolvedValue({ bucket: "test-bucket" }),
	getS3Credentials: vi.fn().mockReturnValue([]),
	paths: mocks.paths,
}));

vi.mock("@dokploy/server/services/server", () => ({ findServerById: vi.fn() }));

const fixture = mkdtempSync(path.join(tmpdir(), "dokploy-volume-restore-"));
const source = path.join(fixture, "source");
const restored = path.join(fixture, "restored");
const backups = path.join(fixture, "backups");
const bin = path.join(fixture, "bin");
const volumeName = "test-volume";
const archiveName = "backup.tar";
const archive = path.join(backups, volumeName, archiveName);
const hasZstd = spawnSync("zstd", ["--version"]).status === 0;

beforeAll(() => {
	for (const directory of [source, restored, bin, path.dirname(archive)]) {
		mkdirSync(directory, { recursive: true });
	}
	mocks.paths.mockReturnValue({ VOLUME_BACKUPS_PATH: backups });

	// Verbose extraction of these filenames exceeds exec's default 1 MiB limit.
	for (let index = 0; index < 10_000; index++) {
		const filename = `image_${index}_${"x".repeat(120)}.jpg`;
		writeFileSync(path.join(source, filename), `image fixture ${index}\n`);
	}
	execFileSync("tar", ["cf", archive, "-C", source, "."]);
	execFileSync("tar", ["czf", `${archive}.gz`, "-C", source, "."]);
	if (hasZstd) {
		execFileSync("zstd", ["-q", "-3", archive, "-o", `${archive}.zst`]);
		// 1 MiB records: up to 1 MiB of padding follows the end-of-archive
		// marker, more than a pipe holds, so zstd is still writing when tar is
		// done with the archive.
		const padded = path.join(path.dirname(archive), "padded.tar");
		execFileSync("tar", ["-b", "2048", "-cf", padded, "-C", source, "."]);
		execFileSync("zstd", ["-q", "-3", "--rm", padded, "-o", `${padded}.zst`]);
		// A valid frame followed by garbage: zstd fails after tar has read a
		// complete archive, so only zstd's own status can report it.
		writeFileSync(
			path.join(path.dirname(archive), "corrupt.tar.zst"),
			Buffer.concat([readFileSync(`${archive}.zst`), Buffer.from("garbage")]),
		);
	}

	// Stub the transport only: the generated command still runs the real tar
	// through execAsyncStream, including both shell layers and exit statuses.
	writeFileSync(
		path.join(bin, "docker"),
		`#!/bin/bash
case "$1" in
  volume) exit 0 ;;
  run)
    while [ "$#" -gt 0 ] && [ "$1" != "bash" ]; do
      if [ "$1" = "-e" ]; then export "$2"; shift; fi
      shift
    done
    shift 2
    volume_path=/volume_data
    backup_path=/backup
    script=\${1/$volume_path/$RESTORE_DIR}
    script=\${script/$backup_path/$BACKUP_DIR}
    exec bash -c "$script"
    ;;
  *) exit 1 ;;
esac
`,
		{ mode: 0o755 },
	);
	writeFileSync(path.join(bin, "rclone"), "#!/bin/sh\nexit 0\n", {
		mode: 0o755,
	});
});

afterAll(() => rmSync(fixture, { recursive: true, force: true }));

const executeRestore = async (
	serviceType: "application" | "compose",
	backupFileName = archiveName,
	searchPath = `${bin}:${globalThis.process.env.PATH}`,
) => {
	const command = await restoreVolume(
		"test-service",
		"test-destination",
		volumeName,
		backupFileName,
		"",
		serviceType,
	);
	const environment = globalThis.process.env;
	return execAsyncStream(command, undefined, {
		env: {
			...environment,
			PATH: searchPath,
			RESTORE_DIR: restored,
			BACKUP_DIR: path.dirname(archive),
		},
	});
};

describe("volume restore output", () => {
	it.each(["application", "compose"] as const)(
		"restores a large %s archive without exceeding the output buffer",
		async (serviceType) => {
			rmSync(restored, { recursive: true, force: true });
			mkdirSync(restored);
			const result = await executeRestore(serviceType);

			expect(result.stdout).toContain("Volume restore completed ✅");
			expect(readdirSync(restored)).toHaveLength(10_000);
			for (const filename of readdirSync(source)) {
				const expected = path.join(source, filename);
				const actual = path.join(restored, filename);
				expect(readFileSync(actual)).toEqual(readFileSync(expected));
				expect(statSync(actual).mode & 0o777).toBe(
					statSync(expected).mode & 0o777,
				);
			}
		},
		30_000,
	);

	it.each(
		hasZstd
			? ["backup.tar.gz", "backup.tar.zst", "padded.tar.zst"]
			: ["backup.tar.gz"],
	)(
		"restores a compressed %s archive",
		async (backupFileName) => {
			rmSync(restored, { recursive: true, force: true });
			mkdirSync(restored);
			const result = await executeRestore("application", backupFileName);

			expect(result.stdout).toContain("Volume restore completed ✅");
			expect(readdirSync(restored)).toHaveLength(10_000);
			for (const filename of readdirSync(source).slice(0, 200)) {
				expect(readFileSync(path.join(restored, filename))).toEqual(
					readFileSync(path.join(source, filename)),
				);
			}
			expect(readdirSync(path.dirname(archive))).not.toContain(
				`${backupFileName}.pipe`,
			);
		},
		30_000,
	);

	it.skipIf(!hasZstd)(
		"fails when zstd reports a corrupt archive",
		async () => {
			rmSync(restored, { recursive: true, force: true });
			mkdirSync(restored);
			await expect(
				executeRestore("application", "corrupt.tar.zst"),
			).rejects.toMatchObject({
				exitCode: expect.any(Number),
				stdout: expect.not.stringContaining("Volume restore completed ✅"),
			});
		},
		30_000,
	);

	it("refuses a zstd archive before touching the volume when zstd is missing", async () => {
		// Only the stubs and bash: no zstd on the search path.
		const tools = path.join(fixture, "tools");
		mkdirSync(tools, { recursive: true });
		for (const tool of ["bash", "sh", "wc", "mkdir"]) {
			const found = spawnSync("bash", ["-c", `command -v ${tool}`], {
				encoding: "utf8",
			}).stdout.trim();
			if (found) symlinkSync(found, path.join(tools, tool));
		}
		rmSync(restored, { recursive: true, force: true });
		mkdirSync(restored);
		await expect(
			executeRestore("application", "backup.tar.zst", `${bin}:${tools}`),
		).rejects.toMatchObject({
			stdout: expect.stringContaining("zstd is required"),
		});
		expect(readdirSync(restored)).toEqual([]);
	}, 30_000);

	it("preserves extraction errors instead of reporting success", async () => {
		await expect(
			executeRestore("application", "missing.tar"),
		).rejects.toMatchObject({
			exitCode: expect.any(Number),
			stdout: expect.not.stringContaining("Volume restore completed ✅"),
		});
	});
});
