import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	createBackup: vi.fn(),
	findBackupById: vi.fn(),
	updateBackupById: vi.fn(),
	findPostgresById: vi.fn(),
	restorePostgresBackup: vi.fn(),
	restoreWebServerBackup: vi.fn(),
	findDestinationRow: vi.fn(),
}));

vi.mock("@dokploy/server/services/sensitive-action", () => ({
	isSensitiveActionAllowed: vi.fn(async () => true),
	SENSITIVE_VERIFICATION_REQUIRED: "SENSITIVE_VERIFICATION_REQUIRED",
}));

vi.mock("@dokploy/server/db", () => ({
	db: {
		query: {
			destinations: { findFirst: mocks.findDestinationRow },
			// The prefixes the service's own backups write to (restore binding).
			backups: { findMany: vi.fn(async () => [{ prefix: "app" }]) },
		},
	},
}));

vi.mock("@dokploy/server/services/permission", () => ({
	checkPermission: vi.fn(async () => undefined),
	checkServicePermissionAndAccess: vi.fn(async () => undefined),
	findServiceOrganizationId: vi.fn(async () => "org-a"),
}));

vi.mock("@dokploy/server", () => ({
	IS_CLOUD: false,
	isRootOrganization: async () => true,
	createBackup: mocks.createBackup,
	findBackupById: mocks.findBackupById,
	updateBackupById: mocks.updateBackupById,
	findPostgresById: mocks.findPostgresById,
	scheduleBackup: vi.fn(),
	removeScheduleBackup: vi.fn(),
}));

vi.mock("@dokploy/server/lib/auth", () => ({
	validateRequest: vi.fn(),
}));

vi.mock("@dokploy/server/utils/restore", () => ({
	restorePostgresBackup: mocks.restorePostgresBackup,
	restoreWebServerBackup: mocks.restoreWebServerBackup,
}));

vi.mock("@dokploy/server/utils/backups/compose", () => ({
	runComposeBackup: vi.fn(),
}));

vi.mock("@dokploy/server/utils/backups/utils", () => ({
	getS3Credentials: vi.fn(),
	normalizeS3Path: vi.fn(),
}));

vi.mock("@dokploy/server/utils/process/execAsync", () => ({
	execAsync: vi.fn(),
	execAsyncRemote: vi.fn(),
}));

vi.mock("@/server/api/utils/audit", () => ({
	audit: vi.fn(async () => undefined),
}));

vi.mock("@/server/api/utils/plan-limits", () => ({
	assertDatabaseBackupLimit: vi.fn(),
}));

vi.mock("@/server/utils/backup", () => ({
	removeJob: vi.fn(),
	schedule: vi.fn(),
	updateJob: vi.fn(),
}));

const { backupRouter } = await import("@/server/api/routers/backup");

const caller = backupRouter.createCaller({
	session: { activeOrganizationId: "org-a" },
	user: { id: "user-1", email: "user@example.com", role: "owner" },
} as Parameters<typeof backupRouter.createCaller>[0]);

const callerAs = (role: string) =>
	backupRouter.createCaller({
		session: { activeOrganizationId: "org-a" },
		user: { id: "user-1", email: "user@example.com", role },
	} as Parameters<typeof backupRouter.createCaller>[0]);

const ownDestination = { destinationId: "dest-a", organizationId: "org-a" };
const foreignDestination = { destinationId: "dest-b", organizationId: "org-b" };

const createInput = {
	schedule: "0 0 * * *",
	prefix: "/",
	database: "app",
	databaseType: "postgres" as const,
	postgresId: "pg-1",
	enabled: false,
};

const updateInput = {
	backupId: "backup-1",
	schedule: "0 0 * * *",
	enabled: false,
	prefix: "/",
	database: "app",
	keepLatestCount: 0,
	serviceName: null,
	metadata: {},
	databaseType: "postgres" as const,
};

const restoreInput = {
	databaseId: "pg-1",
	databaseType: "postgres" as const,
	backupType: "database" as const,
	databaseName: "app",
	backupFile: "app/2024.sql.gz",
};

const drain = async (stream: unknown) => {
	for await (const _ of stream as AsyncIterable<string>) {
	}
};

describe("backup endpoints scope destinations to the active organization", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.createBackup.mockResolvedValue({ backupId: "backup-1" });
		mocks.findBackupById.mockResolvedValue({
			backupId: "backup-1",
			postgresId: "pg-1",
			destinationId: "dest-a",
			enabled: false,
			databaseType: "postgres",
			backupType: "database",
		});
		mocks.findPostgresById.mockResolvedValue({
			postgresId: "pg-1",
			appName: "app",
		});
	});

	it("rejects creating a backup on a destination from another organization", async () => {
		mocks.findDestinationRow.mockResolvedValue(foreignDestination);

		await expect(
			caller.create({ ...createInput, destinationId: "dest-b" }),
		).rejects.toMatchObject({
			message: "You don't have access to this destination.",
		});
		expect(mocks.createBackup).not.toHaveBeenCalled();
	});

	it("creates a backup on a destination of the active organization", async () => {
		mocks.findDestinationRow.mockResolvedValue(ownDestination);

		await caller.create({ ...createInput, destinationId: "dest-a" });

		expect(mocks.createBackup).toHaveBeenCalledTimes(1);
	});

	it("rejects moving a backup to a destination from another organization", async () => {
		mocks.findDestinationRow.mockResolvedValue(foreignDestination);

		await expect(
			caller.update({ ...updateInput, destinationId: "dest-b" }),
		).rejects.toMatchObject({
			message: "You don't have access to this destination.",
		});
		expect(mocks.updateBackupById).not.toHaveBeenCalled();
	});

	it("rejects restoring from a destination of another organization", async () => {
		mocks.findDestinationRow.mockResolvedValue(foreignDestination);

		const stream = await caller.restoreBackupWithLogs({
			...restoreInput,
			destinationId: "dest-b",
		});

		await expect(drain(stream)).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		expect(mocks.restorePostgresBackup).not.toHaveBeenCalled();
	});

	it("restores from a destination of the active organization", async () => {
		mocks.findDestinationRow.mockResolvedValue(ownDestination);

		const stream = await caller.restoreBackupWithLogs({
			...restoreInput,
			destinationId: "dest-a",
		});
		await drain(stream);

		expect(mocks.restorePostgresBackup).toHaveBeenCalledTimes(1);
	});

	describe("restore file binding by role", () => {
		// The service's current backups write below "app/"; this file sits
		// elsewhere (a renamed project, an edited prefix, a recreated database).
		const elsewhere = { ...restoreInput, backupFile: "old-name/2024.sql.gz" };

		beforeEach(() => {
			mocks.findDestinationRow.mockResolvedValue(ownDestination);
		});

		for (const role of ["owner", "admin"]) {
			it(`${role} can restore a file outside the current prefixes`, async () => {
				const stream = await callerAs(role).restoreBackupWithLogs({
					...elsewhere,
					destinationId: "dest-a",
				});
				await drain(stream);
				expect(mocks.restorePostgresBackup).toHaveBeenCalledTimes(1);
			});

			it(`${role} still cannot use '..' or an absolute path`, async () => {
				for (const backupFile of ["../x.sql.gz", "/etc/x.sql.gz"]) {
					const stream = await callerAs(role).restoreBackupWithLogs({
						...restoreInput,
						backupFile,
						destinationId: "dest-a",
					});
					await expect(drain(stream)).rejects.toMatchObject({
						code: "UNAUTHORIZED",
					});
				}
				expect(mocks.restorePostgresBackup).not.toHaveBeenCalled();
			});
		}

		it("a member is bound to the service's current prefixes", async () => {
			const stream = await callerAs("member").restoreBackupWithLogs({
				...elsewhere,
				destinationId: "dest-a",
			});
			await expect(drain(stream)).rejects.toMatchObject({
				code: "UNAUTHORIZED",
			});
			expect(mocks.restorePostgresBackup).not.toHaveBeenCalled();
		});

		it("a member can restore a file below the current prefix", async () => {
			const stream = await callerAs("member").restoreBackupWithLogs({
				...restoreInput,
				destinationId: "dest-a",
			});
			await drain(stream);
			expect(mocks.restorePostgresBackup).toHaveBeenCalledTimes(1);
		});
	});

	it("rejects a web-server schedule on a destination from another organization", async () => {
		mocks.findDestinationRow.mockResolvedValue(foreignDestination);

		await expect(
			caller.create({
				...createInput,
				postgresId: undefined,
				databaseType: "web-server",
				destinationId: "dest-b",
			}),
		).rejects.toMatchObject({
			message: "You don't have access to this destination.",
		});
		expect(mocks.createBackup).not.toHaveBeenCalled();
	});

	it("rejects restoring a web-server backup from a destination of another organization", async () => {
		mocks.findDestinationRow.mockResolvedValue(foreignDestination);

		const stream = await caller.restoreBackupWithLogs({
			...restoreInput,
			databaseId: "",
			databaseType: "web-server",
			destinationId: "dest-b",
		});

		await expect(drain(stream)).rejects.toMatchObject({
			code: "UNAUTHORIZED",
		});
		expect(mocks.restoreWebServerBackup).not.toHaveBeenCalled();
	});
});
