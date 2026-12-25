import path from "node:path";
import { paths } from "@dokploy/server/constants";
import { findComposeById } from "@dokploy/server/services/compose";
import { findDestinationById } from "@dokploy/server/services/destination";
import type { findVolumeBackupById } from "@dokploy/server/services/volume-backups";
import { quote } from "shell-quote";
import {
	buildRcloneCommand,
	getBackupTimestamp,
	getRclonePathAndFlags,
	normalizeS3Path,
} from "../backups/utils";
import { resolveVolumeBackupHost } from "./binding";

interface RestartSafeBackupCommandOptions {
	stopCommand: string;
	backupCommand: string;
	startCommand: string;
	uploadCommand: string;
}

export const createRestartSafeBackupCommand = ({
	stopCommand,
	backupCommand,
	startCommand,
	uploadCommand,
}: RestartSafeBackupCommandOptions) => `
	${stopCommand}
	set +e
	(
		${backupCommand}
	)
	DOKPLOY_VOLUME_BACKUP_STATUS=$?
	(
		set -e
		${startCommand}
	)
	DOKPLOY_VOLUME_RESTART_STATUS=$?
	set -e
	if [ "$DOKPLOY_VOLUME_BACKUP_STATUS" -ne 0 ]; then
		if [ "$DOKPLOY_VOLUME_RESTART_STATUS" -ne 0 ]; then
			echo "Service restart also failed with exit code $DOKPLOY_VOLUME_RESTART_STATUS"
		fi
		exit "$DOKPLOY_VOLUME_BACKUP_STATUS"
	fi
	if [ "$DOKPLOY_VOLUME_RESTART_STATUS" -ne 0 ]; then
		exit "$DOKPLOY_VOLUME_RESTART_STATUS"
	fi
	${uploadCommand}
`;

export type VolumeBackupCompression = "zstd" | "gzip" | "none";

/**
 * How volume archives are compressed. There is no per-backup setting: the
 * instance-wide DOKPLOY_VOLUME_BACKUP_COMPRESSION picks `zstd` (the default),
 * `gzip` or `none` (the plain `.tar` written before compression existed).
 */
export const getVolumeBackupCompression = (
	setting = process.env.DOKPLOY_VOLUME_BACKUP_COMPRESSION,
): VolumeBackupCompression => {
	const value = setting?.trim().toLowerCase();
	return value === "gzip" || value === "none" ? value : "zstd";
};

// Level 3 on one thread: on a mixed volume it costs about a sixth of the CPU
// of level 10 (or of gzip) for an archive about 5% larger, and one thread
// keeps a backup from competing with the services on the host.
const ZSTD_COMPRESS_COMMAND = "zstd -q -f -T1 -3";

// The archive name ends in `.tar` plus this suffix. zstd runs where the
// command runs (the Dokploy container, or a remote server over SSH), not in
// the `ubuntu` helper image, which has no zstd; a host without it falls back
// to gzip instead of failing the backup. Both the backup and the upload step
// run this, because the backup step can run in a subshell.
const getArchiveSuffixCommand = (compression: VolumeBackupCompression) => {
	if (compression === "none") return 'DOKPLOY_VOLUME_ARCHIVE_SUFFIX=""';
	if (compression === "gzip") return "DOKPLOY_VOLUME_ARCHIVE_SUFFIX=.gz";
	return `if command -v zstd >/dev/null 2>&1; then
		DOKPLOY_VOLUME_ARCHIVE_SUFFIX=.zst
	else
		DOKPLOY_VOLUME_ARCHIVE_SUFFIX=.gz
	fi`;
};

export const getVolumeServiceAppName = (
	volumeBackup: Awaited<ReturnType<typeof findVolumeBackupById>>,
): string => {
	if (volumeBackup.compose?.appName) {
		return volumeBackup.serviceName
			? `${volumeBackup.compose.appName}_${volumeBackup.serviceName}`
			: volumeBackup.compose.appName;
	}
	const serviceAppName =
		volumeBackup.application?.appName ||
		volumeBackup.postgres?.appName ||
		volumeBackup.mysql?.appName ||
		volumeBackup.mariadb?.appName ||
		volumeBackup.mongo?.appName ||
		volumeBackup.redis?.appName ||
		volumeBackup.libsql?.appName;
	return serviceAppName || volumeBackup.appName;
};

export const backupVolume = async (
	volumeBackup: Awaited<ReturnType<typeof findVolumeBackupById>>,
	compression = getVolumeBackupCompression(),
) => {
	const { serviceType, volumeName, turnOff, prefix } = volumeBackup;
	const destination = await findDestinationById(volumeBackup.destinationId);
	const serverId = resolveVolumeBackupHost(volumeBackup);
	const { VOLUME_BACKUPS_PATH, VOLUME_BACKUP_LOCK_PATH } = paths(!!serverId);
	// `.tar` here; the compression suffix (`.zst`, `.gz` or none) is only known
	// where the command runs and is appended there.
	const backupFileName = `${volumeName}-${getBackupTimestamp()}.tar`;
	const effectivePrefix = prefix
		? normalizeS3Path(prefix)
		: `${getVolumeServiceAppName(volumeBackup)}/`;
	const bucketDestination = `${effectivePrefix}${backupFileName}`;
	const {
		flags: rcloneFlags,
		path: rcloneDestination,
		envVars,
	} = await getRclonePathAndFlags(destination, bucketDestination);
	const volumeBackupPath = path.join(VOLUME_BACKUPS_PATH, volumeBackup.appName);

	const archiveSuffix = '"$DOKPLOY_VOLUME_ARCHIVE_SUFFIX"';
	const setArchive = `
	${getArchiveSuffixCommand(compression)}
	DOKPLOY_VOLUME_ARCHIVE=${quote([`${volumeBackupPath}/${backupFileName}`])}${archiveSuffix}`;

	const rcloneCommand = buildRcloneCommand(
		`rclone copyto ${rcloneFlags.join(" ")} "$DOKPLOY_VOLUME_ARCHIVE" ${quote([rcloneDestination])}${archiveSuffix}`,
		envVars,
	);

	// GNU tar exits 1 when a file changes while being read, which is expected on a live volume
	const tarCommand = (fileName: string) => `docker run --rm \
  -v ${quote([`${volumeName}:/volume_data`])} \
  -v ${quote([`${volumeBackupPath}:/backup`])} \
  -e BACKUP_FILE_NAME=${quote([fileName])} \
  ubuntu \
  bash -c 'cd /volume_data && tar cvf "/backup/$BACKUP_FILE_NAME" . || [ $? -eq 1 ]'`;

	// The helper writes the tar into a named pipe in the backup directory and
	// the compressor reads it there, so the compressed archive is the only local
	// copy and the data never passes through the Docker daemon (a container's
	// stdout would also be copied into its json log). Neither side may wait on
	// the other forever, so this shell opens the pipe itself: descriptor 8 holds
	// it open until the helper has exited, and the compressor reads descriptor
	// 7. The compressor then reaches end of input even when the helper never
	// opened the pipe, and a compressor that fails (a full disk) is replaced by
	// a drain, so tar is never left writing to a pipe nobody reads.
	const pipe = quote([`${volumeBackupPath}/${backupFileName}.pipe`]);
	const compressedTarCommand = `
	mkdir -p "$(dirname "$DOKPLOY_VOLUME_ARCHIVE")"
	rm -f ${pipe}
	mkfifo ${pipe}
	exec 8<>${pipe}
	exec 7<${pipe}
	{
		if [ "$DOKPLOY_VOLUME_ARCHIVE_SUFFIX" = .zst ]; then
			${ZSTD_COMPRESS_COMMAND} -o "$DOKPLOY_VOLUME_ARCHIVE" <&7
		else
			gzip -c <&7 > "$DOKPLOY_VOLUME_ARCHIVE"
		fi || {
			DOKPLOY_VOLUME_COMPRESS_STATUS=$?
			cat <&7 > /dev/null
			exit "$DOKPLOY_VOLUME_COMPRESS_STATUS"
		}
	} 8>&- &
	DOKPLOY_VOLUME_COMPRESS_PID=$!
	exec 7<&-
	DOKPLOY_VOLUME_TAR_STATUS=0
	${tarCommand(`${backupFileName}.pipe`)} 8>&- || DOKPLOY_VOLUME_TAR_STATUS=$?
	exec 8>&-
	DOKPLOY_VOLUME_COMPRESS_STATUS=0
	wait "$DOKPLOY_VOLUME_COMPRESS_PID" || DOKPLOY_VOLUME_COMPRESS_STATUS=$?
	rm -f ${pipe}
	if [ "$DOKPLOY_VOLUME_TAR_STATUS" != 0 ]; then
		echo "Reading the volume failed with exit code $DOKPLOY_VOLUME_TAR_STATUS"
		exit 1
	fi
	if [ "$DOKPLOY_VOLUME_COMPRESS_STATUS" != 0 ]; then
		echo "Compressing the volume failed with exit code $DOKPLOY_VOLUME_COMPRESS_STATUS"
		exit 1
	fi`;

	const backupCommand = `
	set -e
	${setArchive}
	echo ${quote([`Volume name: ${volumeName}`])}
	echo ${quote([`Backup file name: ${backupFileName}`])}${archiveSuffix}
	echo "Turning off volume backup: ${turnOff ? "Yes" : "No"}"
	echo "Starting volume backup" 
	echo ${quote([`Dir: ${volumeBackupPath}`])}
	${compression === "none" ? tarCommand(backupFileName) : compressedTarCommand}
  echo "Volume backup done ✅"
  `;

	const uploadCommand = `
	${setArchive}
  echo "Starting upload to destination..."
  ${rcloneCommand}
  echo "Upload to destination done ✅"
  echo "Cleaning up local backup file..."
  rm "$DOKPLOY_VOLUME_ARCHIVE"
  echo "Local backup file cleaned up ✅"
  `;

	if (!turnOff) {
		return `
		${backupCommand}
		${uploadCommand}
		`;
	}

	const serviceLockId =
		serviceType === "application"
			? volumeBackup.application?.appName
			: `${volumeBackup.compose?.appName}_${volumeBackup.serviceName}`;

	const lockPath = `${VOLUME_BACKUP_LOCK_PATH}-${serviceLockId}`;

	const lockWrapper = (body: string) => `
		set -e

		LOCK_PATH=${quote([lockPath])}

		echo "Waiting for volume backup lock: $LOCK_PATH"

		if command -v flock >/dev/null 2>&1; then
			exec 9>"$LOCK_PATH"
			flock 9
		else
			LOCK_DIR="$LOCK_PATH.dir"
			while ! mkdir "$LOCK_DIR" 2>/dev/null; do
				echo "Waiting for volume backup lock: $LOCK_PATH"
				sleep 5
			done
			trap 'rm -rf "$LOCK_DIR"' EXIT
		fi

		echo "Volume backup lock acquired"

		${body}

		echo "Volume backup lock released"
	`;

	console.log(
		lockWrapper(`
		echo "Volume backup lock acquired"
		echo "Volume backup lock released"
	`),
	);

	if (serviceType === "application") {
		return lockWrapper(
			createRestartSafeBackupCommand({
				stopCommand: `
				echo "Stopping application to 0 replicas"
				ACTUAL_REPLICAS=$(docker service inspect ${volumeBackup.application?.appName} --format "{{.Spec.Mode.Replicated.Replicas}}")
				echo "Actual replicas: $ACTUAL_REPLICAS"
				docker service update --replicas=0 ${volumeBackup.application?.appName}`,
				backupCommand,
				startCommand: `
				echo "Starting application to $ACTUAL_REPLICAS replicas"
				docker service update --replicas=$ACTUAL_REPLICAS --with-registry-auth ${volumeBackup.application?.appName}`,
				uploadCommand,
			}),
		);
	}
	if (serviceType === "compose") {
		const compose = await findComposeById(
			volumeBackup.compose?.composeId || "",
		);
		let stopCommand = "";
		let startCommand = "";

		if (compose.composeType === "stack") {
			const stackServiceName = `${compose.appName}_${volumeBackup.serviceName}`;
			stopCommand = `
			echo "Stopping compose to 0 replicas"
			echo ${quote([`Service name: ${stackServiceName}`])}
            ACTUAL_REPLICAS=$(docker service inspect ${quote([stackServiceName])} --format "{{.Spec.Mode.Replicated.Replicas}}")
            echo "Actual replicas: $ACTUAL_REPLICAS"
            docker service update --replicas=0 ${quote([stackServiceName])}`;

			startCommand = `
			echo "Starting compose to $ACTUAL_REPLICAS replicas"
			docker service update --replicas=$ACTUAL_REPLICAS --with-registry-auth ${quote([stackServiceName])}`;
		} else {
			stopCommand = `
			echo "Stopping compose container"
            ID=$(docker ps -q --filter ${quote([`label=com.docker.compose.project=${compose.appName}`])} --filter ${quote([`label=com.docker.compose.service=${volumeBackup.serviceName}`])})
            docker stop $ID`;

			startCommand = `
            echo "Starting compose container"
            docker start $ID
			echo "Compose container started"
			`;
		}
		return lockWrapper(
			createRestartSafeBackupCommand({
				stopCommand,
				backupCommand,
				startCommand,
				uploadCommand,
			}),
		);
	}
};
