import path from "node:path";
import { paths } from "@dokploy/server/constants";
import { VOLUME_BACKUP_EXTENSIONS } from "@dokploy/server/db/validations/backup";
import { logger } from "@dokploy/server/lib/logger";
import {
	createDeploymentVolumeBackup,
	updateDeploymentStatus,
} from "@dokploy/server/services/deployment";
import {
	findDestinationById,
	findDestinationByIdForOrganization,
} from "@dokploy/server/services/destination";
import { findVolumeBackupById } from "@dokploy/server/services/volume-backups";
import { loadVolumeBindingFacts } from "@dokploy/server/services/volume-binding";
import {
	execAsync,
	execAsyncRemote,
} from "@dokploy/server/utils/process/execAsync";
import { scheduledJobs, scheduleJob } from "node-schedule";
import { quote } from "shell-quote";
import { withBackupSlot } from "../backups/concurrency";
import {
	buildBackupErrorMessage,
	readBackupLogTail,
} from "../backups/log-tail";
import { getRclonePathAndFlags, normalizeS3Path } from "../backups/utils";
import { sendVolumeBackupNotifications } from "../notifications/volume-backup";
import { backupVolume, getVolumeServiceAppName } from "./backup";
import { evaluateVolumeBinding, resolveVolumeBackupHost } from "./binding";

// Helper functions to extract project info from volume backup
const getProjectName = (
	volumeBackup: Awaited<ReturnType<typeof findVolumeBackupById>>,
): string => {
	const services = [
		volumeBackup.application,
		volumeBackup.compose,
		volumeBackup.postgres,
		volumeBackup.mysql,
		volumeBackup.mariadb,
		volumeBackup.mongo,
		volumeBackup.redis,
		volumeBackup.libsql,
	];

	for (const service of services) {
		if (service?.environment?.project?.name) {
			return service.environment.project.name;
		}
	}

	return "Unknown Project";
};

const getOrganizationId = (
	volumeBackup: Awaited<ReturnType<typeof findVolumeBackupById>>,
): string => {
	const services = [
		volumeBackup.application,
		volumeBackup.compose,
		volumeBackup.postgres,
		volumeBackup.mysql,
		volumeBackup.mariadb,
		volumeBackup.mongo,
		volumeBackup.redis,
		volumeBackup.libsql,
	];

	for (const service of services) {
		if (service?.environment?.project?.organizationId) {
			return service.environment.project.organizationId;
		}
	}

	return "";
};

// A volume backup row is checked again every time it runs, whoever created it
// and whenever: rows written before volume names were bound to their service
// (or edited straight in the database) can still name another tenant's volume.
// The creator's role is not stored, so a row gets the owner/admin reach and
// the claim checks (another organization's namespace, mounts or backups, and
// Dokploy's own volumes) decide.
const assertVolumeBackupBinding = async (
	volumeBackup: Awaited<ReturnType<typeof findVolumeBackupById>>,
) => {
	const services = [
		["application", volumeBackup.applicationId],
		["compose", volumeBackup.composeId],
		["postgres", volumeBackup.postgresId],
		["mysql", volumeBackup.mysqlId],
		["mariadb", volumeBackup.mariadbId],
		["mongo", volumeBackup.mongoId],
		["redis", volumeBackup.redisId],
		["libsql", volumeBackup.libsqlId],
	] as const;
	const owners = services.filter(([, serviceId]) => !!serviceId);
	const [owner] = owners;
	if (owners.length !== 1 || !owner?.[1]) {
		throw new Error(
			"Volume backup refused: it does not belong to exactly one service.",
		);
	}
	const facts = await loadVolumeBindingFacts({
		serviceType: owner[0],
		serviceId: owner[1],
		volumeName: volumeBackup.volumeName,
	});
	// The claims were read for the service's host; the command must run there.
	if (facts.serverId !== resolveVolumeBackupHost(volumeBackup)) {
		throw new Error(
			"Volume backup refused: the service's server changed while the backup was being checked.",
		);
	}
	const verdict = evaluateVolumeBinding(facts, { privileged: true });
	if (!verdict.ok) {
		throw new Error(`Volume backup refused: ${verdict.message}`);
	}
};

export const scheduleVolumeBackup = async (volumeBackupId: string) => {
	const volumeBackup = await findVolumeBackupById(volumeBackupId);
	// Throttle scheduled runs against the same global per-server limit as
	// database/compose backups. Manual runs (runVolumeBackup called directly)
	// stay immediate.
	const serverKey = resolveVolumeBackupHost(volumeBackup);
	scheduleJob(volumeBackupId, volumeBackup.cronExpression, async () => {
		await withBackupSlot(serverKey, volumeBackupId, () =>
			runVolumeBackup(volumeBackupId),
		).catch((error: unknown) => {
			// Same containment as scheduleBackup: node-schedule drops the
			// callback's promise, so a failed run would surface only as a
			// context-free unhandled rejection.
			logger.error(
				{ volumeBackupId, serverId: serverKey ?? null, error },
				"[VolumeBackup] Scheduled volume backup failed",
			);
		});
	});
};

export const removeVolumeBackupJob = async (volumeBackupId: string) => {
	const currentJob = scheduledJobs[volumeBackupId];
	currentJob?.cancel();
};

const cleanupOldVolumeBackups = async (
	volumeBackup: Awaited<ReturnType<typeof findVolumeBackupById>>,
	serverId?: string | null,
) => {
	const { keepLatestCount, prefix, volumeName } = volumeBackup;
	const destination = await findDestinationById(volumeBackup.destinationId);

	if (!keepLatestCount) return;

	try {
		const effectivePrefix = prefix
			? normalizeS3Path(prefix)
			: `${getVolumeServiceAppName(volumeBackup)}/`;
		const {
			flags: rcloneFlags,
			path: backupFilesPath,
			envVars,
		} = await getRclonePathAndFlags(destination, effectivePrefix);
		// One sequence for every archive format: the timestamp comes before the
		// extension, so `.tar` files from before compression sort with the
		// `.tar.zst`/`.tar.gz` ones and age out under the same keepLatestCount.
		const includeFlags = VOLUME_BACKUP_EXTENSIONS.map(
			(extension) => `--include ${quote([`${volumeName}-*${extension}`])}`,
		).join(" ");
		const listCommand = `rclone lsf ${rcloneFlags.join(" ")} ${includeFlags} ${quote([backupFilesPath])}`;
		const sortAndPick = `sort -r | tail -n +$((${keepLatestCount}+1)) | xargs -I{}`;
		const deleteCommand = `rclone delete ${rcloneFlags.join(" ")} ${quote([`${backupFilesPath}{}`])}`;
		// Export crypt passwords so the xargs-spawned `rclone delete` inherits them.
		const envPrefix = envVars ? `export ${envVars}; ` : "";
		const fullCommand = `${envPrefix}${listCommand} | ${sortAndPick} ${deleteCommand}`;

		if (serverId) {
			await execAsyncRemote(serverId, fullCommand);
		} else {
			await execAsync(fullCommand);
		}
	} catch (error) {
		console.error("Volume backup retention error", error);
	}
};

export const runVolumeBackup = async (volumeBackupId: string) => {
	const volumeBackup = await findVolumeBackupById(volumeBackupId);
	const serverId = resolveVolumeBackupHost(volumeBackup);
	const projectName = getProjectName(volumeBackup);
	const organizationId = getOrganizationId(volumeBackup);
	await findDestinationByIdForOrganization(
		volumeBackup.destinationId,
		organizationId,
	);
	const deployment = await createDeploymentVolumeBackup({
		volumeBackupId: volumeBackup.volumeBackupId,
		title: "Volume Backup",
		description: "Volume Backup",
	});
	try {
		// Recorded as a failed run (log, status, notification) like any other
		// failure, before any docker command is built.
		try {
			await assertVolumeBackupBinding(volumeBackup);
		} catch (refusal) {
			const note = `echo ${quote([refusal instanceof Error ? refusal.message : String(refusal)])} >> ${quote([deployment.logPath])}`;
			try {
				if (serverId) {
					await execAsyncRemote(serverId, note);
				} else {
					await execAsync(note);
				}
			} catch (logError) {
				console.error("Failed to write the volume backup refusal", logError);
			}
			throw refusal;
		}
		const command = await backupVolume(volumeBackup);

		const commandWithLog = `(${command}) >> ${quote([deployment.logPath])} 2>&1`;
		if (serverId) {
			await execAsyncRemote(serverId, commandWithLog);
		} else {
			await execAsync(commandWithLog);
		}

		if (volumeBackup.keepLatestCount && volumeBackup.keepLatestCount > 0) {
			await cleanupOldVolumeBackups(volumeBackup, serverId);
		}

		await updateDeploymentStatus(deployment.deploymentId, "done");

		// Map service type to match notification function expectations
		const mappedServiceType =
			volumeBackup.serviceType === "mongo"
				? "mongodb"
				: volumeBackup.serviceType;

		try {
			await sendVolumeBackupNotifications({
				projectName,
				applicationName: volumeBackup.name,
				volumeName: volumeBackup.volumeName,
				serviceType: mappedServiceType,
				type: "success",
				organizationId,
			});
		} catch (notificationError) {
			console.error(
				"Failed to send volume backup success notification",
				notificationError,
			);
		}
	} catch (error) {
		// The whole pipeline is redirected into the deployment log, so the thrown
		// ExecError has no stderr of its own (tar failures used to surface as an
		// error with an EMPTY message). Recover the tail of the log so the
		// notification and the Sentry event say why it failed.
		const logTail = await readBackupLogTail(deployment.logPath, serverId);
		const errorMessage = buildBackupErrorMessage(error, logTail);
		console.error(
			`Volume backup "${volumeBackup.name}" failed: ${errorMessage}`,
		);

		const { VOLUME_BACKUPS_PATH } = paths(!!serverId);
		const volumeBackupPath = path.join(
			VOLUME_BACKUPS_PATH,
			volumeBackup.appName,
		);
		// delete all the local archives (.tar, .tar.zst, .tar.gz) and their
		// named pipes. Best-effort: a cleanup failure must not
		// swallow the original error or leave the deployment stuck on "running".
		const command = `rm -rf ${quote([volumeBackupPath])}/*.tar ${quote([volumeBackupPath])}/*.tar.*`;
		try {
			if (serverId) {
				await execAsyncRemote(serverId, command);
			} else {
				await execAsync(command);
			}
		} catch (cleanupError) {
			console.error(
				"Failed to clean up local volume backup files",
				cleanupError,
			);
		}
		await updateDeploymentStatus(deployment.deploymentId, "error");

		// Send error notification
		const mappedServiceType =
			volumeBackup.serviceType === "mongo"
				? "mongodb"
				: volumeBackup.serviceType;

		try {
			await sendVolumeBackupNotifications({
				projectName,
				applicationName: volumeBackup.name,
				volumeName: volumeBackup.volumeName,
				serviceType: mappedServiceType,
				type: "error",
				organizationId,
				errorMessage,
			});
		} catch (notificationError) {
			console.error(
				"Failed to send volume backup error notification",
				notificationError,
			);
		}
	}
};
