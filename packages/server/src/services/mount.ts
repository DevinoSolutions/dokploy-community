import path from "node:path";
import { paths } from "@dokploy/server/constants";
import { db } from "@dokploy/server/db";
import {
	type apiCreateMount,
	mounts,
	type ServiceType,
	shEscape,
} from "@dokploy/server/db/schema";
import { getUnsafePermissionTargetReason } from "@dokploy/server/utils/docker/bind-mount-policy";
import { removeStagedFiles } from "@dokploy/server/utils/docker/staging";
import {
	assertNoSymlinkEscape,
	createFile,
	getCreateFilesCommand,
	getSymlinkEscapeGuard,
	isValidMountFilePath,
} from "@dokploy/server/utils/docker/utils";
import { removeFileOrDirectory } from "@dokploy/server/utils/filesystem/directory";
import {
	execAsync,
	execAsyncRemote,
} from "@dokploy/server/utils/process/execAsync";
import { TRPCError } from "@trpc/server";
import { eq, type SQL, sql } from "drizzle-orm";
import { quote } from "shell-quote";
import type { z } from "zod";

export type Mount = typeof mounts.$inferSelect;

const hasOwnership = (m: Partial<Mount>) =>
	m.uid !== undefined ||
	m.gid !== undefined ||
	(m.mode !== undefined && m.mode !== null && m.mode !== "");

// The settings that make Dokploy run chown/chmod on the mount's path.
const hasPermissionSettings = (m: Partial<Mount>) =>
	(m.uid !== undefined && m.uid !== null) ||
	(m.gid !== undefined && m.gid !== null) ||
	!!m.mode;

// A bind mount's host path is raw host territory: the recursive chown/chmod
// never runs on a system or Dokploy directory, a socket, a path with `..` or a
// trailing slash, or a path that is not absolute.
const assertSafePermissionTarget = (m: Partial<Mount>) => {
	if (m.type !== "bind" || !m.hostPath || !hasPermissionSettings(m)) return;
	const reason = getUnsafePermissionTargetReason(m.hostPath);
	if (reason !== null) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: `Ownership and permissions are not applied to this host path: ${reason}.`,
		});
	}
};

// Printed by the permission command when it refuses a bind mount's path.
const NOT_APPLIED_MARKER = "mount-permissions-not-applied";

const isNotAppliedError = (error: unknown) => {
	const { message, stderr } = (error ?? {}) as {
		message?: unknown;
		stderr?: unknown;
	};
	return [message, stderr].some((value) =>
		String(value ?? "").includes(NOT_APPLIED_MARKER),
	);
};

const assertValidId = (value: number, label: "uid" | "gid") => {
	if (!Number.isInteger(value) || value < 0) {
		throw new Error(`Invalid ${label}: must be a non-negative integer`);
	}
};

const assertValidMode = (mode: string) => {
	if (!/^[0-7]{3,4}$/.test(mode)) {
		throw new Error(
			"Invalid mode: must be a 3 or 4 digit octal permission string (e.g. 755)",
		);
	}
};

const SAFE_PATH_REGEX = /^[A-Za-z0-9_./ -]+$/;

const assertValidTargetPath = (target: string, label: string) => {
	if (!SAFE_PATH_REGEX.test(target)) {
		throw new Error(
			`Invalid ${label}: only letters, digits, spaces, and "_ . / -" are allowed`,
		);
	}
};

const assertValidVolumeName = (volumeName: string) => {
	if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(volumeName)) {
		throw new Error(
			"Invalid volume name: must start with an alphanumeric character and contain only alphanumerics, '_', '.', or '-'",
		);
	}
};

const buildChownArg = (uid?: number | null, gid?: number | null) => {
	if (uid !== undefined && uid !== null) {
		assertValidId(uid, "uid");
	}
	if (gid !== undefined && gid !== null) {
		assertValidId(gid, "gid");
	}
	if (uid !== undefined && uid !== null && gid !== undefined && gid !== null) {
		return `${uid}:${gid}`;
	}
	if (uid !== undefined && uid !== null) {
		return `${uid}`;
	}
	if (gid !== undefined && gid !== null) {
		return `:${gid}`;
	}
	return "";
};

export const applyMountPermissions = async (mountId: string) => {
	const mount = await findMountById(mountId);
	const serverId = await getServerId(mount);
	const chownArg = buildChownArg(mount.uid ?? null, mount.gid ?? null);
	const haveChown = chownArg !== "";
	const haveChmod = !!mount.mode;
	if (!haveChown && !haveChmod) return;

	if (haveChmod) {
		assertValidMode(mount.mode as string);
	}

	const run = async (command: string) => {
		if (serverId) {
			await execAsyncRemote(serverId, command);
		} else {
			await execAsync(command);
		}
	};

	// Only a directory or a regular file, never a symlink: the target cannot be
	// swapped for a socket, a device or a link to another path. A bind mount's
	// path must also be its own real path, so no component of it is a link, and
	// the recursion never follows one (-h -P; `--` ends the options). A bind
	// mount path that exists but fails that exits non-zero, so the caller hears
	// that nothing was applied; one that does not exist yet is skipped as before.
	const buildPermissionCommand = (target: string, realPathOnly = false) => {
		const escapedTarget = shEscape(target);
		const realPath = realPathOnly
			? ` && [ "$(realpath -- ${escapedTarget})" = ${escapedTarget} ]`
			: "";
		const apply = `${haveChown ? `chown -h -R -P -- ${chownArg} ${escapedTarget};` : ""} ${haveChmod ? `chmod -R -- ${mount.mode} ${escapedTarget};` : ""}`;
		const guard = `{ [ -d ${escapedTarget} ] || [ -f ${escapedTarget} ]; } && [ ! -L ${escapedTarget} ]${realPath}`;
		return realPathOnly
			? `if [ ! -e ${escapedTarget} ] && [ ! -L ${escapedTarget} ]; then :; elif ${guard}; then ${apply} else echo ${NOT_APPLIED_MARKER} >&2; exit 3; fi`
			: `if ${guard}; then ${apply} fi`;
	};

	if (mount.type === "bind") {
		const target = mount.hostPath;
		if (!target) return;
		assertValidTargetPath(target, "hostPath");
		// The path is canonical here, so the value that was checked is the value
		// the command gets
		assertSafePermissionTarget(mount);
		try {
			await run(buildPermissionCommand(target, true));
		} catch (error) {
			if (!isNotAppliedError(error)) throw error;
			throw new TRPCError({
				code: "BAD_REQUEST",
				message:
					"Ownership and permissions were not applied: the host path passes through a symlink or is not a directory or regular file. The mount itself is saved.",
				cause: error,
			});
		}
		return;
	}

	if (mount.type === "file") {
		if (!mount.filePath) return;
		assertValidTargetPath(mount.filePath, "filePath");
		if (mount.filePath.includes("..")) {
			throw new Error("Invalid filePath: path traversal is not allowed");
		}
		const basePath = await getBaseFilesPath(mountId);
		const fullPath = path.join(basePath, mount.filePath);
		await run(buildPermissionCommand(fullPath));
		return;
	}

	if (mount.type === "volume") {
		const vol = mount.volumeName;
		if (!vol) return;
		assertValidVolumeName(vol);
		const inner = [
			haveChown ? `chown -R ${chownArg} /mnt` : "",
			haveChmod ? `chmod -R ${mount.mode} /mnt` : "",
		]
			.filter(Boolean)
			.join(" && ");
		if (inner === "") return;
		const escapedVol = shEscape(vol);
		const cmd = `docker volume inspect ${escapedVol} >/dev/null 2>&1 || docker volume create ${escapedVol}; docker run --rm -v ${escapedVol}:/mnt alpine sh -lc '${inner}'`;
		await run(cmd);
		return;
	}
};

export const createMount = async (input: z.infer<typeof apiCreateMount>) => {
	try {
		// An empty filePath would write the content over the service's whole files/ directory
		if (input.type === "file" && !input.filePath?.trim()) {
			throw new TRPCError({
				code: "BAD_REQUEST",
				message: "File path is required for file mounts",
			});
		}
		// Checked before insert: deleting a saved row runs rm -rf on its path
		if (input.type === "file" && !isValidMountFilePath(input.filePath ?? "")) {
			throw new TRPCError({
				code: "BAD_REQUEST",
				message: `Invalid file path: ${input.filePath}`,
			});
		}
		// Checked before insert: a refused path must not leave a saved row behind
		assertSafePermissionTarget(input);
		const { serviceId, ...rest } = input;
		const value = await db
			.insert(mounts)
			.values({
				...rest,
				...(input.serviceType === "application" && {
					applicationId: serviceId,
				}),
				...(input.serviceType === "compose" && {
					composeId: serviceId,
				}),
				...(input.serviceType === "libsql" && {
					libsqlId: serviceId,
				}),
				...(input.serviceType === "mariadb" && {
					mariadbId: serviceId,
				}),
				...(input.serviceType === "mongo" && {
					mongoId: serviceId,
				}),
				...(input.serviceType === "mysql" && {
					mysqlId: serviceId,
				}),
				...(input.serviceType === "postgres" && {
					postgresId: serviceId,
				}),
				...(input.serviceType === "redis" && {
					redisId: serviceId,
				}),
			})
			.returning()
			.then((value) => value[0]);

		if (!value) {
			throw new TRPCError({
				code: "BAD_REQUEST",
				message: "Error inserting mount",
			});
		}

		if (value.type === "file") {
			await createFileMount(value.mountId);
		}

		if (hasOwnership(value)) {
			await applyMountPermissions(value.mountId);
		}
		return value;
	} catch (error) {
		console.log(error);
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: `Error ${error instanceof Error ? error.message : error}`,
			cause: error,
		});
	}
};

export const createFileMount = async (mountId: string) => {
	try {
		const mount = await findMountById(mountId);
		const baseFilePath = await getBaseFilesPath(mountId);

		const serverId = await getServerId(mount);

		if (serverId) {
			const staged: string[] = [];
			const command = await getCreateFilesCommand({
				serverId,
				outputPath: baseFilePath,
				files: [
					{ filePath: mount.filePath || "", content: mount.content || "" },
				],
				onStaged: (paths) => staged.push(...paths),
			});
			try {
				await execAsyncRemote(serverId, command);
			} catch (error) {
				await removeStagedFiles(serverId, staged);
				throw error;
			}
		} else {
			await createFile(baseFilePath, mount.filePath || "", mount.content || "");
		}
	} catch (error) {
		console.log(`Error creating the file mount: ${error}`);
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: `Error creating the mount ${error instanceof Error ? error.message : error}`,
			cause: error,
		});
	}
};

export const findMountById = async (mountId: string) => {
	const serviceWith = {
		columns: { serverId: true, appName: true },
		with: {
			environment: {
				columns: {},
				with: {
					project: { columns: { organizationId: true } },
				},
			},
		},
	} as const;

	const mount = await db.query.mounts.findFirst({
		where: eq(mounts.mountId, mountId),
		with: {
			application: serviceWith,
			compose: serviceWith,
			libsql: serviceWith,
			mariadb: serviceWith,
			mongo: serviceWith,
			mysql: serviceWith,
			postgres: serviceWith,
			redis: serviceWith,
		},
	});
	if (!mount) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "Mount not found",
		});
	}
	return mount;
};

export const findMountOrganizationId = async (mountId: string) => {
	const mount = await findMountById(mountId);

	if (mount.application) {
		return mount.application.environment.project.organizationId;
	}
	if (mount.compose) {
		return mount.compose.environment.project.organizationId;
	}
	if (mount.libsql) {
		return mount.libsql.environment.project.organizationId;
	}
	if (mount.mariadb) {
		return mount.mariadb.environment.project.organizationId;
	}
	if (mount.mongo) {
		return mount.mongo.environment.project.organizationId;
	}
	if (mount.mysql) {
		return mount.mysql.environment.project.organizationId;
	}
	if (mount.postgres) {
		return mount.postgres.environment.project.organizationId;
	}
	if (mount.redis) {
		return mount.redis.environment.project.organizationId;
	}

	return null;
};

export const updateMount = async (
	mountId: string,
	mountData: Partial<Mount>,
) => {
	if (mountData.filePath && !isValidMountFilePath(mountData.filePath)) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: `Invalid file path: ${mountData.filePath}`,
		});
	}
	// A bind mount saved earlier is not checked again unless the update changes
	// its type, host path or permission settings: it keeps deploying and stays
	// editable for its other fields.
	const current = await findMountById(mountId);
	const empty = (value: unknown) =>
		value === undefined || value === null || value === "" ? null : value;
	const permissionsChanged = (
		["type", "hostPath", "uid", "gid", "mode"] as const
	).some(
		(key) =>
			mountData[key] !== undefined &&
			empty(mountData[key]) !== empty(current[key]),
	);
	if (permissionsChanged) {
		// The mount as it will be saved, checked before anything is written
		const pick = <K extends "type" | "hostPath" | "uid" | "gid" | "mode">(
			key: K,
		) => (mountData[key] === undefined ? current[key] : mountData[key]);
		assertSafePermissionTarget({
			type: pick("type"),
			hostPath: pick("hostPath"),
			uid: pick("uid"),
			gid: pick("gid"),
			mode: pick("mode"),
		});
	}
	const mount = await db.transaction(async (tx) => {
		const mount = await tx
			.update(mounts)
			.set({
				...mountData,
			})
			.where(eq(mounts.mountId, mountId))
			.returning()
			.then((value) => value[0]);

		if (!mount) {
			throw new TRPCError({
				code: "NOT_FOUND",
				message: "Mount not found",
			});
		}

		return await findMountById(mountId);
	});

	if (mount.type === "file") {
		await updateFileMount(mountId);
	}

	if (hasOwnership(mount) && (mount.type !== "bind" || permissionsChanged)) {
		await applyMountPermissions(mountId);
	}
	return mount;
};

export const findMountsByApplicationId = async (
	serviceId: string,
	serviceType: ServiceType,
) => {
	const sqlChunks: SQL[] = [];

	switch (serviceType) {
		case "application":
			sqlChunks.push(eq(mounts.applicationId, serviceId));
			break;
		case "libsql":
			sqlChunks.push(eq(mounts.libsqlId, serviceId));
			break;
		case "mariadb":
			sqlChunks.push(eq(mounts.mariadbId, serviceId));
			break;
		case "mongo":
			sqlChunks.push(eq(mounts.mongoId, serviceId));
			break;
		case "mysql":
			sqlChunks.push(eq(mounts.mysqlId, serviceId));
			break;
		case "postgres":
			sqlChunks.push(eq(mounts.postgresId, serviceId));
			break;
		case "redis":
			sqlChunks.push(eq(mounts.redisId, serviceId));
			break;
		case "compose":
			sqlChunks.push(eq(mounts.composeId, serviceId));
			break;
		default:
			throw new Error(`Unknown service type: ${serviceType}`);
	}
	const mount = await db.query.mounts.findMany({
		where: sql.join(sqlChunks, sql.raw(" ")),
	});

	return mount;
};

export const deleteMount = async (mountId: string) => {
	const { type } = await findMountById(mountId);

	if (type === "file") {
		await deleteFileMount(mountId);
	}

	const deletedMount = await db
		.delete(mounts)
		.where(eq(mounts.mountId, mountId))
		.returning();
	return deletedMount[0];
};

export const updateFileMount = async (mountId: string) => {
	const mount = await findMountById(mountId);
	if (!mount || !mount.filePath) return;
	const basePath = await getBaseFilesPath(mountId);

	try {
		const serverId = await getServerId(mount);
		const staged: string[] = [];
		const command = await getCreateFilesCommand({
			serverId,
			outputPath: basePath,
			files: [{ filePath: mount.filePath, content: mount.content || "" }],
			replaceDirectory: true,
			onStaged: (paths) => staged.push(...paths),
		});
		try {
			if (serverId) {
				await execAsyncRemote(serverId, command);
			} else {
				await execAsync(command);
			}
		} catch (error) {
			await removeStagedFiles(serverId, staged);
			throw error;
		}
	} catch (error) {
		console.log(`Error updating the file mount: ${error}`);
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: `Error updating the mount ${error instanceof Error ? error.message : error}`,
			cause: error,
		});
	}
};

export const readFileMountContent = async (mountId: string) => {
	const mount = await findMountById(mountId);
	if (mount.type !== "file" || !mount.filePath) return null;
	const basePath = await getBaseFilesPath(mountId);
	const fullPath = quote([path.join(basePath, mount.filePath)]);

	// Check the opened file's real path so symlinks can't escape the files dir.
	const command = `base=$(realpath ${quote([basePath])}) && [ -f ${fullPath} ] && { real=$(readlink /proc/self/fd/3 2>/dev/null || realpath ${fullPath}) && case "$real" in "$base"/*) content=$(base64 <&3) && printf 'found:%s' "$content" | tr -d '\\n';; esac; } 3< ${fullPath}; exit 0`;
	const serverId = await getServerId(mount);
	const { stdout } = serverId
		? await execAsyncRemote(serverId, command)
		: await execAsync(command);

	if (!stdout.startsWith("found:")) return null;
	return Buffer.from(stdout.slice("found:".length), "base64").toString("utf8");
};

export const deleteFileMount = async (mountId: string) => {
	const mount = await findMountById(mountId);
	if (!mount.filePath || !isValidMountFilePath(mount.filePath)) return;
	const basePath = await getBaseFilesPath(mountId);

	const fullPath = path.join(basePath, mount.filePath);
	try {
		const serverId = await getServerId(mount);
		if (serverId) {
			const command = `${getSymlinkEscapeGuard(basePath, fullPath)} rm -rf ${quote([fullPath])}`;
			await execAsyncRemote(serverId, command);
		} else {
			assertNoSymlinkEscape(basePath, fullPath);
			await removeFileOrDirectory(fullPath);
		}
	} catch {}
};

export const getBaseFilesPath = async (mountId: string) => {
	const mount = await findMountById(mountId);

	let absoluteBasePath = "";
	let appName = "";
	let directoryPath = "";

	if (mount.serviceType === "application" && mount.application) {
		const { APPLICATIONS_PATH } = paths(!!mount.application.serverId);
		absoluteBasePath = path.resolve(APPLICATIONS_PATH);
		appName = mount.application.appName;
	} else if (mount.serviceType === "postgres" && mount.postgres) {
		const { APPLICATIONS_PATH } = paths(!!mount.postgres.serverId);
		absoluteBasePath = path.resolve(APPLICATIONS_PATH);
		appName = mount.postgres.appName;
	} else if (mount.serviceType === "mariadb" && mount.mariadb) {
		const { APPLICATIONS_PATH } = paths(!!mount.mariadb.serverId);
		absoluteBasePath = path.resolve(APPLICATIONS_PATH);
		appName = mount.mariadb.appName;
	} else if (mount.serviceType === "mongo" && mount.mongo) {
		const { APPLICATIONS_PATH } = paths(!!mount.mongo.serverId);
		absoluteBasePath = path.resolve(APPLICATIONS_PATH);
		appName = mount.mongo.appName;
	} else if (mount.serviceType === "mysql" && mount.mysql) {
		const { APPLICATIONS_PATH } = paths(!!mount.mysql.serverId);
		absoluteBasePath = path.resolve(APPLICATIONS_PATH);
		appName = mount.mysql.appName;
	} else if (mount.serviceType === "redis" && mount.redis) {
		const { APPLICATIONS_PATH } = paths(!!mount.redis.serverId);
		absoluteBasePath = path.resolve(APPLICATIONS_PATH);
		appName = mount.redis.appName;
	} else if (mount.serviceType === "compose" && mount.compose) {
		const { COMPOSE_PATH } = paths(!!mount.compose.serverId);
		appName = mount.compose.appName;
		absoluteBasePath = path.resolve(COMPOSE_PATH);
	} else if (mount.serviceType === "libsql" && mount.libsql) {
		const { APPLICATIONS_PATH } = paths(!!mount.libsql.serverId);
		absoluteBasePath = path.resolve(APPLICATIONS_PATH);
		appName = mount.libsql.appName;
	}
	directoryPath = path.join(absoluteBasePath, appName, "files");

	return directoryPath;
};

type MountNested = Awaited<ReturnType<typeof findMountById>>;
export const getServerId = async (mount: MountNested) => {
	if (mount.serviceType === "application" && mount?.application?.serverId) {
		return mount.application.serverId;
	}
	if (mount.serviceType === "postgres" && mount?.postgres?.serverId) {
		return mount.postgres.serverId;
	}
	if (mount.serviceType === "mariadb" && mount?.mariadb?.serverId) {
		return mount.mariadb.serverId;
	}
	if (mount.serviceType === "mongo" && mount?.mongo?.serverId) {
		return mount.mongo.serverId;
	}
	if (mount.serviceType === "mysql" && mount?.mysql?.serverId) {
		return mount.mysql.serverId;
	}
	if (mount.serviceType === "redis" && mount?.redis?.serverId) {
		return mount.redis.serverId;
	}
	if (mount.serviceType === "compose" && mount?.compose?.serverId) {
		return mount.compose.serverId;
	}
	if (mount.serviceType === "libsql" && mount?.libsql?.serverId) {
		return mount.libsql.serverId;
	}

	return null;
};
