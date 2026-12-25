import path from "node:path";
import {
	isSafeBackupPath,
	isSafeRestoreFilePath,
} from "@dokploy/server/db/validations/backup";
import { quote } from "shell-quote";
import {
	findApplicationById,
	findComposeById,
	findDestinationById,
	paths,
} from "../..";
import { buildRcloneCommand, getRclonePathAndFlags } from "../backups/utils";

export const restoreVolume = async (
	id: string,
	destinationId: string,
	volumeName: string,
	backupFileName: string,
	serverId: string,
	serviceType: "application" | "compose",
) => {
	// Volume backups only write `<prefix>/<volume>-<timestamp>.tar` (plus `.zst`
	// or `.gz` when compressed) below the destination root, and prefixes cannot
	// hold these characters. Anything else is not one of our archives, and the
	// name is also used as a local path.
	if (
		!isSafeBackupPath(backupFileName) ||
		!isSafeRestoreFilePath(backupFileName)
	) {
		throw new Error(
			"Invalid backup file name: it must be a relative .tar, .tar.zst or .tar.gz path without .. segments, control characters, backticks, $, double quotes or backslashes",
		);
	}
	const destination = await findDestinationById(destinationId);
	const { VOLUME_BACKUPS_PATH } = paths(!!serverId);
	const volumeBackupPath = path.join(VOLUME_BACKUPS_PATH, volumeName);
	const {
		flags: rcloneFlags,
		path: backupPath,
		envVars,
	} = await getRclonePathAndFlags(destination, backupFileName);

	// Command to download backup file from the configured destination
	const downloadCommand = buildRcloneCommand(
		`rclone copyto ${rcloneFlags.join(" ")} ${quote([backupPath])} ${quote([`${volumeBackupPath}/${backupFileName}`])}`,
		envVars,
	);

	// `.tar` and `.tar.gz` are read by the helper's tar, which detects gzip on
	// its own. The `ubuntu` helper image has no zstd, so a `.tar.zst` is
	// decompressed where this command runs, into a named pipe the helper's tar
	// reads: no uncompressed copy is written.
	const isZstd = backupFileName.endsWith(".tar.zst");
	const localArchive = quote([`${volumeBackupPath}/${backupFileName}`]);
	const pipe = quote([`${volumeBackupPath}/${backupFileName}.pipe`]);
	const requireZstdCommand = isZstd
		? `
	if ! command -v zstd >/dev/null 2>&1; then
		echo "❌ zstd is required to restore a .tar.zst volume backup and is not installed on this server"
		exit 1
	fi
	`
		: "";
	const tarCommand = (fileName: string, script: string) => `docker run --rm \
		-v ${quote([`${volumeName}:/volume_data`])} \
		-v ${quote([`${volumeBackupPath}:/backup`])} \
		-e BACKUP_FILE_NAME=${quote([fileName])} \
		ubuntu \
		bash -c '${script}'`;
	// tar stops reading at the end-of-archive marker, before the padding that
	// follows it. Reading the pipe to its end lets zstd finish and report its
	// own status, instead of dying on a closed pipe after a good restore.
	// zstd waits on the pipe until tar opens it, so it is stopped when the
	// helper fails before that.
	const extractCommand = isZstd
		? `rm -f ${pipe}
	mkfifo ${pipe}
	zstd -q -d -c ${localArchive} > ${pipe} &
	DOKPLOY_VOLUME_ZSTD_PID=$!
	DOKPLOY_VOLUME_TAR_STATUS=0
	${tarCommand(`${backupFileName}.pipe`, 'cd /volume_data && { tar xf - . && cat > /dev/null; } < "/backup/$BACKUP_FILE_NAME"')} || DOKPLOY_VOLUME_TAR_STATUS=$?
	if [ "$DOKPLOY_VOLUME_TAR_STATUS" != 0 ]; then
		kill "$DOKPLOY_VOLUME_ZSTD_PID" 2>/dev/null || true
	fi
	DOKPLOY_VOLUME_ZSTD_STATUS=0
	wait "$DOKPLOY_VOLUME_ZSTD_PID" || DOKPLOY_VOLUME_ZSTD_STATUS=$?
	rm -f ${pipe}
	if [ "$DOKPLOY_VOLUME_TAR_STATUS" != 0 ]; then
		exit "$DOKPLOY_VOLUME_TAR_STATUS"
	fi
	if [ "$DOKPLOY_VOLUME_ZSTD_STATUS" != 0 ]; then
		echo "Decompressing the backup failed with exit code $DOKPLOY_VOLUME_ZSTD_STATUS"
		exit 1
	fi`
		: tarCommand(
				backupFileName,
				'cd /volume_data && tar xf "/backup/$BACKUP_FILE_NAME" .',
			);

	// Base restore command that creates the volume and restores data
	const baseRestoreCommand = `
	set -e
	echo ${quote([`Volume name: ${volumeName}`])}
	echo ${quote([`Backup file name: ${backupFileName}`])}
	echo ${quote([`Volume backup path: ${volumeBackupPath}`])}
	echo "Downloading backup from destination..."
	mkdir -p ${quote([volumeBackupPath])}
	${downloadCommand}
	echo "Download completed ✅"
	echo "Creating new volume and restoring data..."
	${extractCommand}
	echo "Volume restore completed ✅"
	`;

	// Function to check if volume exists and get containers using it
	const checkVolumeCommand = `
	${requireZstdCommand}
	# Check if volume exists
	VOLUME_EXISTS=$(docker volume ls -q --filter name="^${volumeName}$" | wc -l)
	echo "Volume exists: $VOLUME_EXISTS"
	
	if [ "$VOLUME_EXISTS" = "0" ]; then
		echo "Volume doesn't exist, proceeding with direct restore"
		${baseRestoreCommand}
	else
		echo "Volume exists, checking for containers using it (including stopped ones)..."
		
		# Get ALL containers (running and stopped) using this volume - much simpler with native filter!
		CONTAINERS_USING_VOLUME=$(docker ps -a --filter "volume=${volumeName}" --format "{{.ID}}|{{.Names}}|{{.State}}|{{.Labels}}")
		
		if [ -z "$CONTAINERS_USING_VOLUME" ]; then
			echo "Volume exists but no containers are using it"
			echo "Removing existing volume and proceeding with restore"
			docker volume rm ${volumeName} --force
			${baseRestoreCommand}
		else
			echo ""
			echo "⚠️  WARNING: Cannot restore volume as it is currently in use!"
			echo ""
			echo "📋 The following containers are using volume '${volumeName}':"
			echo ""
			
			echo "$CONTAINERS_USING_VOLUME" | while IFS='|' read container_id container_name container_state labels; do
				echo "   🐳 Container: $container_name ($container_id)"
				echo "      Status: $container_state"
				
				# Determine container type
				if echo "$labels" | grep -q "com.docker.swarm.service.name="; then
					SERVICE_NAME=$(echo "$labels" | grep -o "com.docker.swarm.service.name=[^,]*" | cut -d'=' -f2)
					echo "      Type: Docker Swarm Service ($SERVICE_NAME)"
				elif echo "$labels" | grep -q "com.docker.compose.project="; then
					PROJECT_NAME=$(echo "$labels" | grep -o "com.docker.compose.project=[^,]*" | cut -d'=' -f2)
					echo "      Type: Docker Compose ($PROJECT_NAME)"
				else
					echo "      Type: Regular Container"
				fi
				echo ""
			done
			
			echo ""
			echo "🔧 To restore this volume, please:"
			echo "   1. Stop all containers/services using this volume"
			echo "   2. Remove the existing volume: docker volume rm ${volumeName}"
			echo "   3. Run the restore operation again"
			echo ""
			echo "❌ Volume restore aborted - volume is in use"
			
			exit 1
		fi
	fi
	`;

	if (serviceType === "application") {
		const application = await findApplicationById(id);
		return `
		echo "=== VOLUME RESTORE FOR APPLICATION ==="
		echo "Application: ${application.appName}"
		${checkVolumeCommand}
		`;
	}

	if (serviceType === "compose") {
		const compose = await findComposeById(id);

		return `
		echo "=== VOLUME RESTORE FOR COMPOSE ==="
		echo "Compose: ${compose.appName}"
		echo "Compose Type: ${compose.composeType}"
		${checkVolumeCommand}
		`;
	}

	// Fallback for unknown service types
	return checkVolumeCommand;
};
