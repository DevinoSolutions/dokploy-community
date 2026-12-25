import { execFileSync, spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isSafeRestoreFilePath } from "@dokploy/server/db/validations/backup";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

const mocks = vi.hoisted(() => ({ root: "" }));
const root = mkdtempSync(path.join(tmpdir(), "dokploy-volume-compress-"));
mocks.root = root;

vi.mock("@dokploy/server/constants", async (importOriginal) => ({
	...(await importOriginal<typeof import("@dokploy/server/constants")>()),
	paths: () => ({
		VOLUME_BACKUPS_PATH: `${mocks.root}/volume-backups`,
		VOLUME_BACKUP_LOCK_PATH: `${mocks.root}/lock`,
	}),
}));

vi.mock("@dokploy/server/services/destination", () => ({
	findDestinationById: vi.fn(async () => ({
		bucket: "bucket",
		accessKey: "key",
		secretAccessKey: "secret",
		region: "us-east-1",
		endpoint: "https://s3.example.com",
		provider: "AWS",
		additionalFlags: [],
	})),
}));

const { backupVolume, getVolumeBackupCompression } = await import(
	"@dokploy/server/utils/volume-backups/backup"
);

const source = path.join(root, "source");
const bucket = path.join(root, "bucket");
const extracted = path.join(root, "extracted");
const bin = path.join(root, "bin");
// Every tool the generated command needs except zstd, for the fallback test.
const binWithoutZstd = path.join(root, "bin-without-zstd");
const localBackups = path.join(root, "volume-backups", "vb-app");

const hasZstd = spawnSync("zstd", ["--version"]).status === 0;

beforeAll(() => {
	for (const directory of [source, bin, binWithoutZstd]) {
		mkdirSync(directory, { recursive: true });
	}
	mkdirSync(path.join(source, "nested dir"));
	writeFileSync(path.join(source, "app.log"), "log line\n".repeat(50_000));
	writeFileSync(path.join(source, "nested dir", "data.bin"), "x".repeat(4096));

	// Stub the transport only: the helper's script runs for real on the host,
	// with the volume and backup mounts pointed at temp directories.
	writeFileSync(
		path.join(bin, "docker"),
		`#!/bin/bash
case "$1" in
  run)
    while [ "$#" -gt 0 ] && [ "$1" != "bash" ]; do
      if [ "$1" = "-e" ]; then export "$2"; shift; fi
      shift
    done
    shift 2
    volume_path=/volume_data
    backup_path=/backup
    script=\${1/$volume_path/$VOLUME_DIR}
    script=\${script/$backup_path/$BACKUP_DIR}
    if [ -n "$TAR_EXIT" ]; then script="tar() { return $TAR_EXIT; }; $script"; fi
    exec bash -c "$script"
    ;;
  service)
    echo "$*" >> "$DOCKER_CALLS"
    if [ "$2" = inspect ]; then echo 1; fi
    ;;
  *) exit 1 ;;
esac
`,
		{ mode: 0o755 },
	);
	// "Uploads" into a local folder: the last two arguments are source and
	// destination, and the destination keeps its key below the bucket.
	writeFileSync(
		path.join(bin, "rclone"),
		`#!/bin/bash
[ "$1" = copyto ] || exit 1
source="\${@: -2:1}"
key="\${@: -1}"
key="\${key#:s3:bucket/}"
mkdir -p "$BUCKET_DIR/$(dirname "$key")"
cp "$source" "$BUCKET_DIR/$key"
`,
		{ mode: 0o755 },
	);
	for (const tool of [
		"bash",
		"sh",
		"tar",
		"gzip",
		"cat",
		"rm",
		"mkdir",
		"cp",
		"dirname",
		"mkfifo",
		"flock",
	]) {
		const found = spawnSync("bash", ["-c", `command -v ${tool}`], {
			encoding: "utf8",
		}).stdout.trim();
		if (found) symlinkSync(found, path.join(binWithoutZstd, tool));
	}
});

beforeEach(() => {
	for (const directory of [bucket, extracted, localBackups]) {
		rmSync(directory, { recursive: true, force: true });
	}
	mkdirSync(extracted, { recursive: true });
	rmSync(path.join(root, "docker-calls"), { force: true });
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

const volumeBackup = (overrides: Record<string, unknown> = {}) =>
	({
		serviceType: "application",
		volumeName: "data",
		turnOff: false,
		prefix: "",
		appName: "vb-app",
		destinationId: "destination",
		application: { appName: "my-app", serverId: null },
		...overrides,
	}) as any;

const backupCommand = async (...args: Parameters<typeof backupVolume>) =>
	(await backupVolume(...args)) as string;

const run = (
	command: string,
	options: { withoutZstd?: boolean; tarExit?: number } = {},
) => {
	const environment = globalThis.process.env;
	return spawnSync("sh", ["-c", command], {
		encoding: "utf8",
		env: {
			...environment,
			PATH: options.withoutZstd
				? `${bin}:${binWithoutZstd}`
				: `${bin}:${environment.PATH}`,
			VOLUME_DIR: source,
			BACKUP_DIR: localBackups,
			BUCKET_DIR: bucket,
			DOCKER_CALLS: path.join(root, "docker-calls"),
			...(options.tarExit ? { TAR_EXIT: String(options.tarExit) } : {}),
		},
	});
};

const uploaded = () =>
	existsSync(path.join(bucket, "my-app"))
		? readdirSync(path.join(bucket, "my-app"))
		: [];

const expectSameAsSource = (archive: string, tarFlags: string[]) => {
	execFileSync("tar", [...tarFlags, "-xf", archive, "-C", extracted]);
	for (const file of ["app.log", path.join("nested dir", "data.bin")]) {
		expect(
			readFileSync(path.join(extracted, file)).equals(
				readFileSync(path.join(source, file)),
			),
		).toBe(true);
	}
};

describe("volume backup compression", () => {
	it.skipIf(!hasZstd)(
		"uploads a zstd archive and leaves no local copy",
		async () => {
			const result = run(await backupCommand(volumeBackup()));

			expect(result.status).toBe(0);
			const [file] = uploaded();
			expect(uploaded()).toHaveLength(1);
			expect(file).toMatch(/^data-.*\.tar\.zst$/);
			expect(result.stdout).toContain(`Backup file name: ${file}`);
			// The verbose file list still reaches the log.
			expect(result.stdout).toContain("./app.log");
			expect(isSafeRestoreFilePath(`my-app/${file}`)).toBe(true);
			expectSameAsSource(path.join(bucket, "my-app", file as string), [
				"--zstd",
			]);
			expect(readdirSync(localBackups)).toEqual([]);
		},
	);

	it("falls back to gzip where zstd is not installed", async () => {
		const result = run(await backupCommand(volumeBackup()), {
			withoutZstd: true,
		});

		expect(result.status).toBe(0);
		const [file] = uploaded();
		expect(file).toMatch(/^data-.*\.tar\.gz$/);
		expect(result.stdout).toContain(`Backup file name: ${file}`);
		expectSameAsSource(path.join(bucket, "my-app", file as string), ["-z"]);
		expect(readdirSync(localBackups)).toEqual([]);
	});

	it("writes gzip when the instance asks for it", async () => {
		const result = run(await backupCommand(volumeBackup(), "gzip"));

		expect(result.status).toBe(0);
		expect(uploaded()[0]).toMatch(/^data-.*\.tar\.gz$/);
		expectSameAsSource(path.join(bucket, "my-app", uploaded()[0] as string), [
			"-z",
		]);
	});

	it("writes the plain tar when compression is off", async () => {
		mkdirSync(localBackups, { recursive: true });
		const result = run(await backupCommand(volumeBackup(), "none"));

		expect(result.status).toBe(0);
		const [file] = uploaded();
		expect(file).toMatch(/^data-.*\.tar$/);
		expectSameAsSource(path.join(bucket, "my-app", file as string), []);
		expect(readdirSync(localBackups)).toEqual([]);
	});

	it.each(["zstd", "gzip"] as const)(
		"does not upload a %s archive when reading the volume fails",
		async (compression) => {
			const result = run(await backupCommand(volumeBackup(), compression), {
				tarExit: 2,
			});

			expect(result.status).not.toBe(0);
			expect(result.stdout).toContain("Reading the volume failed");
			expect(result.stdout).not.toContain("Starting upload");
			expect(uploaded()).toEqual([]);
		},
	);

	it("fails without hanging or uploading when the compressor fails", async () => {
		// A zstd that dies without reading: tar must still be able to finish.
		const broken = path.join(root, "bin-broken-zstd");
		mkdirSync(broken, { recursive: true });
		writeFileSync(path.join(broken, "zstd"), "#!/bin/sh\nexit 3\n", {
			mode: 0o755,
		});
		const environment = globalThis.process.env;
		const result = spawnSync(
			"sh",
			["-c", await backupCommand(volumeBackup())],
			{
				encoding: "utf8",
				timeout: 20_000,
				env: {
					...environment,
					PATH: `${broken}:${bin}:${environment.PATH}`,
					VOLUME_DIR: source,
					BACKUP_DIR: localBackups,
					BUCKET_DIR: bucket,
				},
			},
		);

		expect(result.status).toBe(1);
		expect(result.stdout).toContain(
			"Compressing the volume failed with exit code 3",
		);
		expect(result.stdout).not.toContain("Starting upload");
		expect(uploaded()).toEqual([]);
	});

	it("uploads the same archive after the service is stopped and restarted", async () => {
		const result = run(await backupCommand(volumeBackup({ turnOff: true })));

		expect(result.status).toBe(0);
		expect(uploaded()).toHaveLength(1);
		expect(uploaded()[0]).toMatch(/^data-.*\.tar\.(zst|gz)$/);
		const calls = readFileSync(path.join(root, "docker-calls"), "utf8");
		expect(calls).toContain("service update --replicas=0 my-app");
		expect(calls).toContain("service update --replicas=1");
	});

	it("reads the instance setting", () => {
		expect(getVolumeBackupCompression(undefined)).toBe("zstd");
		expect(getVolumeBackupCompression("")).toBe("zstd");
		expect(getVolumeBackupCompression("anything")).toBe("zstd");
		expect(getVolumeBackupCompression(" GZIP ")).toBe("gzip");
		expect(getVolumeBackupCompression("none")).toBe("none");
	});
});

describe("isSafeRestoreFilePath", () => {
	it("accepts every archive format volume backups have written", () => {
		for (const name of [
			"app/data-2026.tar",
			"app/data-2026.tar.zst",
			"app/data-2026.tar.gz",
		]) {
			expect(isSafeRestoreFilePath(name)).toBe(true);
		}
		for (const name of [
			"app/data-2026.zst",
			"app/data-2026.sql.gz",
			"app/data-2026.tar.pipe",
			"/app/data-2026.tar.zst",
			"app/../data-2026.tar.gz",
		]) {
			expect(isSafeRestoreFilePath(name)).toBe(false);
		}
	});
});
