import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
	afterAll,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";

// keepLatestCount has to count the `.tar` archives written before compression
// together with the `.tar.zst` / `.tar.gz` ones, or the old ones never age out.
const mocks = vi.hoisted(() => ({
	findVolumeBackupById: vi.fn(),
	execAsync: vi.fn(),
	execAsyncRemote: vi.fn(),
}));

vi.mock("@dokploy/server/db", () => ({
	db: {
		query: {
			destinations: {
				findFirst: vi.fn(async () => ({
					destinationId: "dest-a",
					organizationId: "org-a",
				})),
			},
		},
	},
}));

vi.mock("@dokploy/server/constants", () => ({
	paths: () => ({ VOLUME_BACKUPS_PATH: "/tmp/volume-backups" }),
}));

vi.mock("@dokploy/server/services/deployment", () => ({
	createDeploymentVolumeBackup: vi.fn(async () => ({
		deploymentId: "dep-1",
		logPath: "/tmp/dep-1.log",
	})),
	updateDeploymentStatus: vi.fn(),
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
	findDestinationByIdForOrganization: vi.fn(),
}));

vi.mock("@dokploy/server/services/volume-backups", () => ({
	findVolumeBackupById: mocks.findVolumeBackupById,
}));

vi.mock("@dokploy/server/services/volume-binding", () => ({
	loadVolumeBindingFacts: vi.fn(async () => ({
		volumeName: "data",
		serviceType: "application",
		serviceId: "app-1",
		appName: "my-app",
		serverId: null,
		recordedOnOwnMount: true,
		recordedOnOtherSameOrgMount: false,
		declaredByComposeFile: false,
		claimedByOtherOrganization: false,
	})),
}));

vi.mock("@dokploy/server/utils/volume-backups/binding", () => ({
	evaluateVolumeBinding: () => ({ ok: true }),
	resolveVolumeBackupHost: () => null,
}));

vi.mock("@dokploy/server/utils/backups/log-tail", () => ({
	readBackupLogTail: vi.fn(async () => ""),
	buildBackupErrorMessage: (error: Error) => error.message,
}));

vi.mock("@dokploy/server/utils/volume-backups/backup", () => ({
	backupVolume: vi.fn(async () => "true"),
	getVolumeServiceAppName: vi.fn(() => "my-app"),
}));

vi.mock("@dokploy/server/utils/notifications/volume-backup", () => ({
	sendVolumeBackupNotifications: vi.fn(),
}));

vi.mock("@dokploy/server/utils/process/execAsync", () => ({
	execAsync: mocks.execAsync,
	execAsyncRemote: mocks.execAsyncRemote,
}));

const { runVolumeBackup } = await import(
	"@dokploy/server/utils/volume-backups/utils"
);

const root = mkdtempSync(path.join(tmpdir(), "dokploy-volume-retention-"));
const bin = path.join(root, "bin");
const remote = path.join(root, "bucket", "my-app");

beforeAll(() => {
	mkdirSync(bin, { recursive: true });
	// A local folder stands in for the bucket. `lsf` lists the names matching
	// any --include pattern, `delete` removes the one file it is given.
	writeFileSync(
		path.join(bin, "rclone"),
		`#!/bin/bash
verb=$1; shift
patterns=()
while [ "$#" -gt 1 ]; do
  if [ "$1" = --include ]; then patterns+=("$2"); shift; fi
  shift
done
target="$BUCKET_ROOT/\${1#:s3:bucket/}"
case "$verb" in
  lsf)
    for file in "$target"*; do
      name=\${file##*/}
      for pattern in "\${patterns[@]}"; do
        # shellcheck disable=SC2053
        if [[ $name == $pattern ]]; then echo "$name"; break; fi
      done
    done
    ;;
  delete) rm "$target" ;;
  *) exit 1 ;;
esac
`,
		{ mode: 0o755 },
	);
});

beforeEach(() => {
	vi.clearAllMocks();
	rmSync(remote, { recursive: true, force: true });
	mkdirSync(remote, { recursive: true });
	mocks.execAsync.mockImplementation(async (command: string) => {
		if (!command.includes("rclone lsf")) return { stdout: "", stderr: "" };
		const environment = globalThis.process.env;
		const result = spawnSync("sh", ["-c", command], {
			encoding: "utf8",
			env: {
				...environment,
				PATH: `${bin}:${environment.PATH}`,
				BUCKET_ROOT: path.join(root, "bucket"),
			},
		});
		if (result.status !== 0) throw new Error(result.stderr);
		return { stdout: result.stdout, stderr: result.stderr };
	});
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

const row = (keepLatestCount: number) => ({
	volumeBackupId: "vb-1",
	name: "data",
	appName: "vb-app",
	volumeName: "data",
	serviceType: "application",
	applicationId: "app-1",
	destinationId: "dest-a",
	prefix: "",
	keepLatestCount,
	application: {
		appName: "my-app",
		serverId: null,
		environment: { project: { name: "project", organizationId: "org-a" } },
	},
});

describe("volume backup retention across archive formats", () => {
	it("ages out old .tar archives together with compressed ones", async () => {
		for (const name of [
			"data-2026-12-20T02-00-00-000Z.tar",
			"data-2026-12-21T02-00-00-000Z.tar",
			"data-2026-12-22T02-00-00-000Z.tar",
			"data-2026-12-23T02-00-00-000Z.tar.gz",
			"data-2026-12-24T02-00-00-000Z.tar.zst",
			"data-2026-12-25T02-00-00-000Z.tar.zst",
			// Not this backup's archives: left alone.
			"data-2026-12-19T02-00-00-000Z.tar.zst.part",
			"other-2026-12-01T02-00-00-000Z.tar",
			"data-2026-12-01T02-00-00-000Z.sql.gz",
		]) {
			writeFileSync(path.join(remote, name), "");
		}
		mocks.findVolumeBackupById.mockResolvedValue(row(3));

		await runVolumeBackup("vb-1");

		expect(readdirSync(remote).sort()).toEqual([
			"data-2026-12-01T02-00-00-000Z.sql.gz",
			"data-2026-12-19T02-00-00-000Z.tar.zst.part",
			"data-2026-12-23T02-00-00-000Z.tar.gz",
			"data-2026-12-24T02-00-00-000Z.tar.zst",
			"data-2026-12-25T02-00-00-000Z.tar.zst",
			"other-2026-12-01T02-00-00-000Z.tar",
		]);
	});

	it("keeps everything when fewer archives exist than keepLatestCount", async () => {
		for (const name of [
			"data-2026-12-24T02-00-00-000Z.tar",
			"data-2026-12-25T02-00-00-000Z.tar.zst",
		]) {
			writeFileSync(path.join(remote, name), "");
		}
		mocks.findVolumeBackupById.mockResolvedValue(row(3));

		await runVolumeBackup("vb-1");

		expect(readdirSync(remote)).toHaveLength(2);
	});

	it("removes failed local archives of every format", async () => {
		mocks.findVolumeBackupById.mockResolvedValue(row(0));
		mocks.execAsync.mockImplementation(async (command: string) => {
			if (command.includes("dep-1.log")) throw new Error("backup failed");
			return { stdout: "", stderr: "" };
		});

		await runVolumeBackup("vb-1");

		const cleanup = mocks.execAsync.mock.calls
			.map((call) => String(call[0]))
			.find((command) => command.startsWith("rm -rf"));
		expect(cleanup).toBe(
			"rm -rf /tmp/volume-backups/vb-app/*.tar /tmp/volume-backups/vb-app/*.tar.*",
		);
	});
});
