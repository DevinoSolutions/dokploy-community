import fs from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import { docker, paths } from "@dokploy/server/constants";
import { isEncrypted } from "@dokploy/server/lib/encryption";
import type { Compose } from "@dokploy/server/services/compose";
import type { ContainerInfo, ResourceRequirements } from "dockerode";
import { parse } from "dotenv";
import { quote } from "shell-quote";
import { loginDockerToECR } from "../aws/ecr";
import type { ApplicationNested } from "../builders";
import type { LibsqlNested } from "../databases/libsql";
import type { MariadbNested } from "../databases/mariadb";
import type { MongoNested } from "../databases/mongo";
import type { MysqlNested } from "../databases/mysql";
import type { PostgresNested } from "../databases/postgres";
import type { RedisNested } from "../databases/redis";
import { execAsync, execAsyncRemote } from "../process/execAsync";
import { spawnAsync } from "../process/spawnAsync";
import { getRemoteDocker } from "../servers/remote-docker";
import { normalizeSwarmHealthCheck } from "./health-check";
import {
	getInstallStagedFileCommand,
	getStagedFilePath,
	type StageOptions,
	stageFiles,
} from "./staging";

interface RegistryAuth {
	username: string;
	password: string;
	registryUrl: string;
	/** AWS ECR credentials for SDK-based token acquisition and Docker login. */
	ecr?: {
		awsAccessKeyId?: string;
		awsSecretAccessKey?: string;
		awsRegion?: string;
	};
}

export const pullImage = async (
	dockerImage: string,
	onData?: (data: any) => void,
	authConfig?: Partial<RegistryAuth>,
): Promise<void> => {
	try {
		if (!dockerImage) {
			throw new Error("Docker image not found");
		}

		if (authConfig?.ecr) {
			await loginDockerToECR({
				awsAccessKeyId: authConfig.ecr.awsAccessKeyId || "",
				awsSecretAccessKey: authConfig.ecr.awsSecretAccessKey || "",
				awsRegion: authConfig.ecr.awsRegion || "",
				registryUrl: authConfig.registryUrl,
			});
		} else if (authConfig?.username && authConfig?.password) {
			await spawnAsync(
				"docker",
				[
					"login",
					authConfig.registryUrl || "",
					"-u",
					authConfig.username,
					"-p",
					authConfig.password,
				],
				onData,
			);
		}
		await spawnAsync("docker", ["pull", dockerImage], onData);
	} catch (error) {
		throw error;
	}
};

export const pullRemoteImage = async (
	dockerImage: string,
	serverId: string,
	onData?: (data: any) => void,
	authConfig?: Partial<RegistryAuth>,
): Promise<void> => {
	try {
		if (!dockerImage) {
			throw new Error("Docker image not found");
		}

		// Handle ECR authentication for remote servers
		if (authConfig?.ecr) {
			await loginDockerToECR(
				{
					awsAccessKeyId: authConfig.ecr.awsAccessKeyId || "",
					awsSecretAccessKey: authConfig.ecr.awsSecretAccessKey || "",
					awsRegion: authConfig.ecr.awsRegion || "",
					registryUrl: authConfig.registryUrl,
				},
				serverId,
			);
		}

		const remoteDocker = await getRemoteDocker(serverId);

		await new Promise((resolve, reject) => {
			remoteDocker.pull(
				dockerImage,
				{ authconfig: authConfig },
				(err, stream) => {
					if (err) {
						reject(err);
						return;
					}

					remoteDocker.modem.followProgress(
						stream as Readable,
						(err: Error | null, res) => {
							if (!err) {
								resolve(res);
							}
							if (err) {
								reject(err);
							}
						},
						(event) => {
							onData?.(event);
						},
					);
				},
			);
		});
	} catch (error) {
		throw error;
	}
};

export const containerExists = async (containerName: string) => {
	const container = docker.getContainer(containerName);
	try {
		await container.inspect();
		return true;
	} catch {
		return false;
	}
};

export const stopService = async (appName: string) => {
	try {
		await execAsync(`docker service scale ${appName}=0 `);
	} catch (error) {
		console.error(error);
		return error;
	}
};

export const stopServiceRemote = async (serverId: string, appName: string) => {
	try {
		await execAsyncRemote(serverId, `docker service scale ${appName}=0 `);
	} catch (error) {
		console.error(error);
		return error;
	}
};

export const getContainerByName = (name: string): Promise<ContainerInfo> => {
	const opts = {
		limit: 1,
		filters: {
			name: [name],
		},
	};
	return new Promise((resolve, reject) => {
		docker.listContainers(opts, (err, containers) => {
			if (err) {
				reject(err);
			} else if (containers?.length === 0) {
				reject(new Error(`No container found with name: ${name}`));
			} else if (containers && containers?.length > 0 && containers[0]) {
				resolve(containers[0]);
			}
		});
	});
};

/**
 * Docker commands sent using this method are held in a hold when Docker is busy.
 *
 * https://github.com/Dokploy/dokploy/pull/3064
 */
export const dockerIdleExec = (command: string) => `
check_interval=10
max_wait=300
waited=0

echo "Preparing for execution..."

while true; do
  docker_processes=$(pgrep -af "(docker|podman) [a-zA-Z]")
  # Swarm pulls don't show up in the process list (moby/moby#53321)
  swarm_pulls=$(docker node ps self --filter desired-state=running --filter desired-state=ready --format '{{.CurrentState}}' 2>/dev/null | grep '^Preparing')

  if [ -z "\${docker_processes}" ] && [ -z "\${swarm_pulls}" ]; then
    echo "Docker is idle. Starting execution..."

    break
  fi

  if [ "\${waited}" -ge "\${max_wait}" ]; then
    echo "Docker still busy after \${max_wait}s, proceeding anyway." >&2

    break
  fi

  echo "Docker is busy. It will check again in \${check_interval} seconds..."

  sleep "\${check_interval}"
  waited=$((waited + check_interval))
done

${command}

echo "Execution completed."
`;

// A stopped Traefik must stay startable; keeping its container also keeps its image from `image prune --all`.
const skipIfTraefikStopped = (command: string) => `
if docker container inspect --format '{{.State.Running}}' dokploy-traefik dokploy-traefik-previous 2>/dev/null | grep -q false; then
    echo "Skipping '${command}': dokploy-traefik is stopped"
else
    ${command}
fi
`;

/**
 * A routine builder prune removes build cache unused for longer than this. A `--all` prune
 * walks the whole BuildKit store in one write transaction; on a large store
 * that blocks every `docker build` on the host until it finishes (2026-11-02:
 * hours, on a 340 MB cache database).
 */
export const BUILDER_PRUNE_MAX_AGE = "168h";

export type BuilderPruneOptions = {
	/** Prune the entire unused cache, not just entries unused for a week. */
	all?: boolean;
};

export const builderPruneCommand = ({
	all = false,
}: BuilderPruneOptions = {}) =>
	dockerIdleExec(
		all
			? "docker builder prune --all --force"
			: `docker builder prune --force --filter until=${BUILDER_PRUNE_MAX_AGE}`,
	);

/**
 * `system prune` prunes the build cache too, and `--all` is passed on to that
 * prune, so a bare `system prune --all` walks the whole BuildKit store. By
 * default it is limited by age like the builder prune (for build cache,
 * `until` means unused for that long).
 */
export const systemPruneCommand = ({ all = false }: BuilderPruneOptions = {}) =>
	dockerIdleExec(
		skipIfTraefikStopped(
			all
				? "docker system prune --all --force"
				: `docker system prune --force --filter until=${BUILDER_PRUNE_MAX_AGE}`,
		),
	);

const cleanupCommands = {
	containers: dockerIdleExec(
		skipIfTraefikStopped("docker container prune --force"),
	),
	images: dockerIdleExec("docker image prune --all --force"),
	volumes: dockerIdleExec("docker volume prune --all --force"),
	builders: builderPruneCommand(),
	system: systemPruneCommand(),
};

export const cleanupContainers = async (serverId?: string) => {
	try {
		const command = cleanupCommands.containers;

		if (serverId) {
			await execAsyncRemote(serverId, command);
		} else {
			await execAsync(command);
		}
	} catch (error) {
		console.error(error);

		throw error;
	}
};

export const cleanupImages = async (serverId?: string) => {
	try {
		const command = cleanupCommands.images;

		if (serverId) {
			await execAsyncRemote(serverId, command);
		} else {
			await execAsync(command);
		}
	} catch (error) {
		console.error(error);

		throw error;
	}
};

export const cleanupVolumes = async (serverId?: string) => {
	try {
		const command = cleanupCommands.volumes;

		if (serverId) {
			await execAsyncRemote(serverId, command);
		} else {
			await execAsync(command);
		}
	} catch (error) {
		console.error(error);

		throw error;
	}
};

export const cleanupBuilders = async (
	serverId?: string,
	options: BuilderPruneOptions = {},
) => {
	try {
		const command = builderPruneCommand(options);

		if (serverId) {
			await execAsyncRemote(serverId, command);
		} else {
			await execAsync(command);
		}
	} catch (error) {
		console.error(error);

		throw error;
	}
};

export const cleanupSystem = async (
	serverId?: string,
	options: BuilderPruneOptions = {},
) => {
	try {
		const command = systemPruneCommand(options);

		if (serverId) {
			await execAsyncRemote(serverId, command);
		} else {
			await execAsync(command);
		}
	} catch (error) {
		console.error(error);

		throw error;
	}
};

/**
 * Volume cleanup should always be performed manually by the user. The reason is that during automatic cleanup, a volume may be deleted due to a stopped container, which is a dangerous situation.
 *
 * https://github.com/Dokploy/dokploy/pull/3267
 */
const excludedCleanupAllCommands: (keyof typeof cleanupCommands)[] = [
	"volumes",
];

export type CleanupAllOptions = {
	/**
	 * Prunes to leave out. `builders` and `system` both walk the BuildKit store,
	 * so a caller that found builds running on the host skips them together.
	 */
	skip?: Array<keyof typeof cleanupCommands>;
	/** Run the builder and system prunes over the whole cache, not by age. */
	all?: boolean;
	/**
	 * Asked before every prune after the first. When it answers true (or throws)
	 * the remaining prunes are skipped: `image prune --all` and `system prune
	 * --all` delete any tagged image no container uses, so a deploy that started
	 * after the caller's idle check must not be run over.
	 */
	shouldAbort?: () => Promise<boolean> | boolean;
};

/** `aborted` is true when `shouldAbort` stopped the run before every prune ran. */
export const cleanupAll = async (
	serverId?: string,
	{ shouldAbort, skip = [], all = false }: CleanupAllOptions = {},
): Promise<{ aborted: boolean }> => {
	let first = true;
	const commands = {
		...cleanupCommands,
		builders: builderPruneCommand({ all }),
		system: systemPruneCommand({ all }),
	};
	for (const [key, command] of Object.entries(commands) as [
		keyof typeof cleanupCommands,
		string,
	][]) {
		if (excludedCleanupAllCommands.includes(key) || skip.includes(key)) {
			continue;
		}

		if (shouldAbort && !first) {
			let abort = true;
			try {
				abort = await shouldAbort();
			} catch (error) {
				console.error("Docker cleanup: abort check failed, stopping", error);
			}
			if (abort) return { aborted: true };
		}
		first = false;

		try {
			if (serverId) {
				await execAsyncRemote(serverId, command);
			} else {
				await execAsync(command);
			}
		} catch (error) {
			console.error(
				`Docker cleanup: "${key}" failed${serverId ? ` on server ${serverId}` : ""}`,
				error,
			);
		}
	}
	return { aborted: false };
};

export interface DockerDiskUsageItem {
	type: string;
	totalCount: number;
	active: number;
	size: string;
	reclaimable: string;
	sizeBytes: number;
}

const parseSizeToBytes = (size: string): number => {
	const match = size.match(/^([\d.]+)\s*([KMGT]?B)$/i);
	if (!match) return 0;
	const value = Number.parseFloat(match[1] as string);
	const unit = (match[2] as string).toUpperCase();
	const multipliers: Record<string, number> = {
		B: 1,
		KB: 1024,
		MB: 1024 ** 2,
		GB: 1024 ** 3,
		TB: 1024 ** 4,
	};
	return value * (multipliers[unit] || 0);
};

export const getDockerDiskUsage = async (
	serverId?: string,
): Promise<DockerDiskUsageItem[]> => {
	const command = "docker system df --format '{{json .}}'";
	const { stdout } = serverId
		? await execAsyncRemote(serverId, command)
		: await execAsync(command);

	const lines = stdout.trim().split("\n").filter(Boolean);
	return lines.map((line) => {
		const data = JSON.parse(line);
		return {
			type: data.Type,
			totalCount: Number.parseInt(data.TotalCount, 10) || 0,
			active: Number.parseInt(data.Active, 10) || 0,
			size: data.Size,
			reclaimable: data.Reclaimable,
			sizeBytes: parseSizeToBytes(data.Size),
		};
	});
};

export interface DockerBuildCacheItem {
	id: string;
	type: string;
	description: string;
	size: string;
	sizeBytes: number;
	createdSince: string;
	lastUsedSince: string;
	usageCount: number;
	shared: boolean;
	inUse: boolean;
}

export const getBuildCache = async (
	serverId?: string,
): Promise<DockerBuildCacheItem[]> => {
	try {
		const command = "docker system df -v --format '{{json .}}'";
		const { stdout } = serverId
			? await execAsyncRemote(serverId, command)
			: await execAsync(command);

		const diskUsage = JSON.parse(stdout.trim());
		return ((diskUsage?.BuildCache ?? []) as Record<string, string>[]).map(
			(entry) => ({
				id: entry.ID ?? "",
				type: entry.CacheType ?? "",
				description: entry.Description ?? "",
				size: entry.Size ?? "",
				sizeBytes: parseSizeToBytes(entry.Size ?? ""),
				createdSince: entry.CreatedSince ?? "",
				lastUsedSince: entry.LastUsedSince ?? "",
				usageCount: Number.parseInt(entry.UsageCount ?? "0", 10) || 0,
				shared: entry.Shared === "true",
				inUse: entry.InUse === "true",
			}),
		);
	} catch (error) {
		console.error(error);
		return [];
	}
};

export const startService = async (appName: string) => {
	try {
		await execAsync(`docker service scale ${appName}=1 `);
	} catch (error) {
		console.error(error);
		throw error;
	}
};

export const startServiceRemote = async (serverId: string, appName: string) => {
	try {
		await execAsyncRemote(serverId, `docker service scale ${appName}=1 `);
	} catch (error) {
		console.error(error);
		throw error;
	}
};

export const removeService = async (
	appName: string,
	serverId?: string | null,
	_deleteVolumes = false,
) => {
	try {
		const command = `docker service rm ${appName}`;

		if (serverId) {
			await execAsyncRemote(serverId, command);
		} else {
			await execAsync(command);
		}
	} catch (error) {
		return error;
	}
};

export const prepareEnvironmentVariables = (
	serviceEnv: string | null,
	projectEnv?: string | null,
	environmentEnv?: string | null,
	serviceFqdns?: Record<string, string> | null,
) => {
	for (const source of [serviceEnv, projectEnv, environmentEnv]) {
		if (source?.includes("${{vault.")) {
			throw new Error(
				"Unresolved vault reference: call withResolvedVaultRefs() on the entity before preparing environment variables",
			);
		}
		// Undecryptable columns arrive as ciphertext that dotenv drops; compose prepends lines, so check each.
		if (source?.split("\n").some((line) => isEncrypted(line.trim()))) {
			throw new Error(
				"Environment variables could not be decrypted. BETTER_AUTH_SECRET or ENCRYPTION_KEY changed after they were saved; restore the previous secret or re-enter the variables.",
			);
		}
	}
	const projectVars = parse(projectEnv ?? "");
	const environmentVars = parse(environmentEnv ?? "");
	const serviceVars = parse(serviceEnv ?? "");

	const resolvedVars = Object.entries(serviceVars).map(([key, value]) => {
		let resolvedValue = value;

		// Replace project variables
		if (projectVars) {
			resolvedValue = resolvedValue.replace(
				/\$\{\{project\.(.*?)\}\}/g,
				(_, ref) => {
					if (projectVars[ref] !== undefined) {
						return projectVars[ref];
					}
					throw new Error(
						`Invalid project environment variable: project.${ref}`,
					);
				},
			);
		}

		// Replace environment variables
		if (environmentVars) {
			resolvedValue = resolvedValue.replace(
				/\$\{\{environment\.(.*?)\}\}/g,
				(_, ref) => {
					if (environmentVars[ref] !== undefined) {
						return environmentVars[ref];
					}
					throw new Error(`Invalid environment variable: environment.${ref}`);
				},
			);
		}

		// Replace cross-service references: ${{service.<name>.fqdn}}
		// Resolves to the public URL of another service in the same environment.
		// The name->fqdn map is precomputed by the caller (it requires a DB
		// lookup); this keeps the function pure and synchronous.
		resolvedValue = resolvedValue.replace(
			/\$\{\{service\.(.*?)\.fqdn\}\}/g,
			(_, name) => {
				if (serviceFqdns && serviceFqdns[name] !== undefined) {
					return serviceFqdns[name];
				}
				throw new Error(`Invalid service reference: service.${name}.fqdn`);
			},
		);

		// Replace self-references (service variables)
		resolvedValue = resolvedValue.replace(/\$\{\{(.*?)\}\}/g, (_, ref) => {
			if (serviceVars[ref] !== undefined) {
				return serviceVars[ref];
			}
			throw new Error(`Invalid service environment variable: ${ref}`);
		});

		return `${key}=${resolvedValue}`;
	});

	return resolvedVars;
};

export interface PredefinedEnvApplication {
	applicationId: string;
	appName: string;
	name: string;
	branch?: string | null;
	sourceType?: string | null;
	dockerImage?: string | null;
	environment: {
		name: string;
		project: {
			name: string;
		};
	};
}

export interface PredefinedEnvDomain {
	host: string;
	https?: boolean | null;
	port?: number | null;
}

/**
 * Extracts the tag portion of a docker image reference, ignoring any registry
 * host[:port]/ prefix and digest (`@sha256:...`) suffix. Falls back to
 * `latest` when no explicit tag is present (matching Docker's own default).
 */
const getDockerImageTag = (dockerImage: string): string => {
	const lastSlash = dockerImage.lastIndexOf("/");
	const nameAndTag =
		lastSlash === -1 ? dockerImage : dockerImage.slice(lastSlash + 1);
	const atIndex = nameAndTag.indexOf("@");
	const withoutDigest =
		atIndex === -1 ? nameAndTag : nameAndTag.slice(0, atIndex);
	const colon = withoutDigest.lastIndexOf(":");
	if (colon === -1) {
		return "latest";
	}
	return withoutDigest.slice(colon + 1) || "latest";
};

/**
 * Computes the Dokploy-provided predefined environment variables (`DOKPLOY_*`)
 * for an application. Every value is derived from data already persisted on the
 * application, its environment/project and its primary domain — so this needs
 * no schema changes. Injected at deploy time (see `mechanizeDockerContainer`),
 * they let an app read its own domain/identity without the user duplicating it,
 * and can be referenced from user env, e.g. `NEXTAUTH_URL=${{DOKPLOY_URL}}`.
 *
 * Implements a subset of Dokploy/dokploy#3829. Vars that would require data the
 * fork does not persist (commit SHA, image digest) or a new schema column
 * (user-selectable primary domain) are intentionally omitted — see PR notes.
 */
export const getPredefinedEnvVariables = (
	application: PredefinedEnvApplication,
	domain?: PredefinedEnvDomain | null,
): Record<string, string> => {
	const variables: Record<string, string> = {
		DOKPLOY_APPLICATION_ID: application.applicationId,
		DOKPLOY_CONTAINER_NAME: application.appName,
		DOKPLOY_APP_NAME: application.name,
		DOKPLOY_PROJECT_NAME: application.environment.project.name,
		DOKPLOY_ENVIRONMENT_NAME: application.environment.name,
	};

	if (application.branch && application.sourceType !== "docker") {
		variables.DOKPLOY_BRANCH = application.branch;
	}

	if (application.sourceType === "docker" && application.dockerImage) {
		variables.DOKPLOY_IMAGE_TAG = getDockerImageTag(application.dockerImage);
	}

	if (domain?.host) {
		const scheme = domain.https ? "https" : "http";
		variables.DOKPLOY_FQDN = domain.host;
		variables.DOKPLOY_URL = `${scheme}://${domain.host}`;
		if (domain.port !== null && domain.port !== undefined) {
			variables.DOKPLOY_PORT = String(domain.port);
		}
	}

	return variables;
};

/**
 * Prepends the predefined `DOKPLOY_*` variables to a service's raw env string,
 * skipping any key the user has already defined so an explicit user value always
 * wins. The result is fed to `prepareEnvironmentVariables`, so predefined vars
 * are both present in the container env and available for `${{...}}` references.
 */
export const mergePredefinedEnvVariables = (
	predefined: Record<string, string>,
	serviceEnv: string | null,
): string => {
	const userVars = parse(serviceEnv ?? "");
	const lines = Object.entries(predefined)
		.filter(([key]) => !(key in userVars))
		.map(([key, value]) => `${key}=${value}`);
	if (serviceEnv && serviceEnv.length > 0) {
		lines.push(serviceEnv);
	}
	return lines.join("\n");
};

export const prepareEnvironmentVariablesForShell = (
	serviceEnv: string | null,
	projectEnv?: string | null,
	environmentEnv?: string | null,
): string[] => {
	const envVars = prepareEnvironmentVariables(
		serviceEnv,
		projectEnv,
		environmentEnv,
	);
	// Using shell-quote library to properly escape shell arguments
	// This is the standard way to handle special characters in shell commands
	return envVars.map((env) => quote([env]));
};

export const prepareEnvironmentVariablesForFile = (
	serviceEnv: string | null,
	projectEnv?: string | null,
	environmentEnv?: string | null,
): string[] => {
	const envVars = prepareEnvironmentVariables(
		serviceEnv,
		projectEnv,
		environmentEnv,
	);

	return envVars.map((pair) => {
		const [key, value] = parseEnvironmentKeyValuePair(pair);
		const escapedValue = value
			.replace(/\\/g, "\\\\")
			.replace(/"/g, '\\"')
			.replace(/\$(?!\{[A-Za-z_][A-Za-z0-9_]*(?::?[-+?][^{}]*)?\})/g, "\\$");
		return `${key}="${escapedValue}"`;
	});
};

export const parseEnvironmentKeyValuePair = (
	pair: string,
): [string, string] => {
	const [key, ...valueParts] = pair.split("=");
	if (!key || !valueParts.length) {
		throw new Error(`Invalid environment variable pair: ${pair}`);
	}

	return [key, valueParts.join("=")];
};

export const getEnvironmentVariablesObject = (
	input: string | null,
	projectEnv?: string | null,
	environmentEnv?: string | null,
) => {
	const envs = prepareEnvironmentVariables(input, projectEnv, environmentEnv);

	const jsonObject: Record<string, string> = {};

	for (const pair of envs) {
		const [key, value] = parseEnvironmentKeyValuePair(pair);
		if (key && value) {
			jsonObject[key] = value;
		}
	}

	return jsonObject;
};

export const generateVolumeMounts = (mounts: ApplicationNested["mounts"]) => {
	if (!mounts || mounts.length === 0) {
		return [];
	}

	return mounts
		.filter((mount) => mount.type === "volume")
		.map((mount) => ({
			Type: "volume" as const,
			Source: mount.volumeName || "",
			Target: mount.mountPath,
		}));
};

export const generateShmMount = (
	shmSize: string | null | undefined,
	existingMounts: ReadonlyArray<{ Target?: string }>,
) => {
	if (!shmSize) {
		return [];
	}
	if (!/^[1-9]\d*$/.test(shmSize)) {
		throw new Error("SHM size must be a positive safe integer in bytes");
	}

	const sizeBytes = Number(shmSize);
	if (!Number.isSafeInteger(sizeBytes)) {
		throw new Error("SHM size must be a positive safe integer in bytes");
	}
	if (existingMounts.some((mount) => mount.Target === "/dev/shm")) {
		return [];
	}

	return [
		{
			Target: "/dev/shm",
			Source: "",
			Type: "tmpfs" as const,
			TmpfsOptions: {
				SizeBytes: sizeBytes,
				Mode: 0o1777,
			},
		},
	];
};

type Resources = {
	memoryLimit: string | null;
	memoryReservation: string | null;
	cpuLimit: string | null;
	cpuReservation: string | null;
};
export const calculateResources = ({
	memoryLimit,
	memoryReservation,
	cpuLimit,
	cpuReservation,
}: Resources): ResourceRequirements => {
	return {
		Limits: {
			MemoryBytes: memoryLimit ? Number.parseInt(memoryLimit) : undefined,
			NanoCPUs: cpuLimit ? Number.parseInt(cpuLimit) : undefined,
		},
		Reservations: {
			MemoryBytes: memoryReservation
				? Number.parseInt(memoryReservation)
				: undefined,
			NanoCPUs: cpuReservation ? Number.parseInt(cpuReservation) : undefined,
		},
	};
};

export const generateConfigContainer = (
	application: Partial<ApplicationNested>,
) => {
	const {
		healthCheckSwarm,
		restartPolicySwarm,
		placementSwarm,
		updateConfigSwarm,
		rollbackConfigSwarm,
		modeSwarm,
		labelsSwarm,
		replicas,
		mounts,
		stopGracePeriodSwarm,
		endpointSpecSwarm,
		logDriverSwarm,
		ulimitsSwarm,
	} = application;

	const haveMounts = mounts && mounts.length > 0;
	const normalizedHealthCheck = normalizeSwarmHealthCheck(healthCheckSwarm);

	return {
		...(normalizedHealthCheck && {
			HealthCheck: normalizedHealthCheck,
		}),
		...(restartPolicySwarm && {
			RestartPolicy: restartPolicySwarm,
		}),
		...(placementSwarm
			? {
					Placement: placementSwarm,
				}
			: {
					// if app have mounts keep manager as constraint
					Placement: {
						Constraints: haveMounts ? ["node.role==manager"] : [],
					},
				}),
		...(labelsSwarm && {
			Labels: labelsSwarm,
		}),
		...(modeSwarm
			? {
					Mode: modeSwarm,
				}
			: {
					// use replicas value if no modeSwarm provided
					Mode: {
						Replicated: {
							Replicas: replicas,
						},
					},
				}),
		...(rollbackConfigSwarm
			? { RollbackConfig: rollbackConfigSwarm }
			: {
					// default rollback config to match update config
					RollbackConfig: {
						Parallelism: 1,
						Order: "start-first",
					},
				}),
		...(updateConfigSwarm
			? { UpdateConfig: updateConfigSwarm }
			: {
					// default config if no updateConfigSwarm provided
					UpdateConfig: {
						Parallelism: 1,
						Order: "start-first",
						FailureAction: "rollback",
					},
				}),
		...(stopGracePeriodSwarm !== null &&
			stopGracePeriodSwarm !== undefined && {
				StopGracePeriod: stopGracePeriodSwarm,
			}),
		...(endpointSpecSwarm && {
			EndpointSpec: {
				...(endpointSpecSwarm.Mode && { Mode: endpointSpecSwarm.Mode }),
				Ports:
					endpointSpecSwarm.Ports?.map((port) => ({
						Protocol: (port.Protocol || "tcp") as "tcp" | "udp" | "sctp",
						TargetPort: port.TargetPort || 0,
						PublishedPort: port.PublishedPort || 0,
						PublishMode: (port.PublishMode || "host") as "ingress" | "host",
					})) || [],
			},
		}),
		...(ulimitsSwarm &&
			ulimitsSwarm.length > 0 && {
				Ulimits: ulimitsSwarm,
			}),
		...(logDriverSwarm?.Name && {
			LogDriver: {
				Name: logDriverSwarm.Name,
				...(logDriverSwarm.Options && { Options: logDriverSwarm.Options }),
			},
		}),
	};
};

export const generateBindMounts = (mounts: ApplicationNested["mounts"]) => {
	if (!mounts || mounts.length === 0) {
		return [];
	}

	return mounts
		.filter((mount) => mount.type === "bind")
		.map((mount) => ({
			Type: "bind" as const,
			Source: mount.hostPath || "",
			Target: mount.mountPath,
		}));
};

export const generateFileMounts = (
	appName: string,
	service:
		| ApplicationNested
		| LibsqlNested
		| MongoNested
		| MariadbNested
		| MysqlNested
		| PostgresNested
		| RedisNested,
) => {
	const { mounts } = service;
	const { APPLICATIONS_PATH } = paths(!!service.serverId);
	if (!mounts || mounts.length === 0) {
		return [];
	}

	return mounts
		.filter((mount) => mount.type === "file")
		.map((mount) => {
			const fileName = mount.filePath;
			const absoluteBasePath = path.resolve(APPLICATIONS_PATH);
			const directory = path.join(absoluteBasePath, appName, "files");
			const sourcePath = path.join(directory, fileName || "");
			return {
				Type: "bind" as const,
				Source: sourcePath,
				Target: mount.mountPath,
			};
		});
};

export const isValidMountFilePath = (filePath: string) => {
	const relative = path.relative("/base", path.join("/base", filePath));
	return (
		!!relative && relative !== ".." && !relative.startsWith(`..${path.sep}`)
	);
};

const resolveMountFilePath = (outputPath: string, filePath: string) => {
	if (!isValidMountFilePath(filePath)) {
		throw new Error(`Invalid file path: ${filePath}`);
	}
	return path.join(outputPath, filePath);
};

// The lexical path check can't see symlinks planted inside the directory by a container or a repository.
export const assertNoSymlinkEscape = (basePath: string, fullPath: string) => {
	const target = path.resolve(fullPath);
	let existingDirectory = path.dirname(target);
	while (!fs.existsSync(existingDirectory)) {
		existingDirectory = path.dirname(existingDirectory);
	}
	const realBase = fs.realpathSync(basePath);
	const realDirectory = fs.realpathSync(existingDirectory);
	if (
		!`${realDirectory}${path.sep}`.startsWith(`${realBase}${path.sep}`) ||
		fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink()
	) {
		throw new Error(`Path escapes its base directory: ${fullPath}`);
	}
};

export const getSymlinkEscapeGuard = (basePath: string, fullPath: string) => {
	const target = path.resolve(fullPath);
	return `
	existing_dir=${quote([path.dirname(target)])};
	while [ ! -e "$existing_dir" ]; do existing_dir="$(dirname "$existing_dir")"; done;
	real_dir="$(cd "$existing_dir" && pwd -P)";
	real_base="$(cd ${quote([basePath])} && pwd -P)";
	case "$real_dir/" in "$real_base/"*) ;; *) echo "Path escapes its base directory" >&2; exit 1;; esac;
	if [ -L ${quote([target])} ]; then echo "Path escapes its base directory" >&2; exit 1; fi;
`;
};

/**
 * Shell function (defined once per script) that writes a file below the files
 * directory without a check-then-write gap on any path. Arguments: base
 * directory, source file ("-" = stdin, "" = none, a directory entry), directory
 * relative to the base, file name ("" = directory entry), replace mode (0, 1 =
 * rm -rf a directory in the way, 2 = rmdir).
 *
 * It `cd`s into the base, then walks the relative directory one component at a
 * time: an existing component is entered (a link to a directory is fine),
 * a missing one is created with a plain `mkdir` (a dangling link is refused),
 * and after every `cd` `pwd -P` must still be inside the base. Nothing is ever
 * created by path, so a component swapped for a link meanwhile can only lead to
 * a refusal, never to a write outside. The file is then written relative to
 * that cwd and refused when its final component is a link.
 *
 * The write itself: `dd oflag=nofollow` (GNU coreutils) opens the target without
 * following a link and keeps an existing file's inode, which a single-file bind
 * mount depends on. Hosts whose dd lacks it (busybox, BSD; probed on the host
 * that runs the script) take a safe path instead of a plain copy: the content is
 * written to a new file (O_EXCL, so a planted link is not followed) and moved
 * over the target with `mv -fT`, a rename that replaces a link itself and
 * refuses a directory. The trade-off: the file gets a new inode there (its mode
 * is copied), so a container that bind-mounts that single file keeps seeing the
 * old content until it is recreated; a directory bind mount is not affected.
 */
export const GUARDED_FILE_WRITE_FUNCTION = `__mount_put() {
cd "$1" || return 1
b=$(pwd -P)
r=$3
while [ -n "$r" ]; do
c=\${r%%/*}
case $r in */*) r=\${r#*/};; *) r=;; esac
case $c in ''|.) continue;; ..) return 1;; esac
if [ ! -e "./$c" ]; then [ ! -L "./$c" ] || return 1; mkdir "./$c" || return 1; fi
[ -d "./$c" ] || return 1
cd "./$c" || return 1
case "$(pwd -P)/" in "$b/"*) ;; *) echo "Directory is outside the files directory" >&2; return 1;; esac
done
[ -n "$4" ] || return 0
[ ! -L "./$4" ] || { echo "Refusing to write through a symlink" >&2; return 1; }
if [ -d "./$4" ]; then
if [ "$5" = 1 ]; then rm -rf "./$4" || return 1; elif [ "$5" = 2 ]; then rmdir "./$4" || return 1; fi
fi
[ "$2" != - ] || set -- "$1" /dev/stdin "$3" "$4" "$5"
if dd if=/dev/null of=/dev/null count=0 oflag=nofollow 2>/dev/null; then
dd if="$2" of="./$4" bs=64k oflag=nofollow 2>/dev/null
else
i=0
while t="./.dokploy-put.$$.$i"; [ -e "$t" ] || [ -L "$t" ]; do i=$((i+1)); done
( set -C; cat "$2" > "$t" ) || { rm -f "$t"; return 1; }
if [ -e "./$4" ]; then
o=$(stat -c "%u:%g %a" "./$4") && chown -h "\${o% *}" "$t" && chmod "\${o#* }" "$t" || { rm -f "$t"; return 1; }
mv -fT "$t" "./$4" || { rm -f "$t"; return 1; }
echo "File mount \${3:+$3/}$4 was replaced; recreate the container to pick up the new content."
else mv -fT "$t" "./$4" || { rm -f "$t"; return 1; }
fi
fi
}`;

/**
 * One call of GUARDED_FILE_WRITE_FUNCTION for `fullPath` below `basePath`
 * (a directory entry when `isDirectory`), to run after the function is
 * defined. It runs in a subshell, because the function `cd`s. `staged` is a
 * file on the host, or "-" for standard input. `replace`: 1 removes a directory
 * sitting where the file goes, 2 removes it only when empty.
 */
export const getGuardedFileWriteCommand = ({
	basePath,
	fullPath,
	staged = "",
	isDirectory = false,
	replace = 0,
}: {
	basePath: string;
	fullPath: string;
	staged?: string;
	isDirectory?: boolean;
	replace?: 0 | 1 | 2;
}) => {
	const relative = path
		.relative(path.resolve(basePath), path.resolve(fullPath))
		.split(path.sep)
		.join("/");
	const directory = isDirectory ? relative : path.posix.dirname(relative);
	const name = isDirectory ? "" : path.posix.basename(relative);
	return `( __mount_put ${quote([path.resolve(basePath)])} ${quote([staged])} ${quote([directory === "." ? "" : directory])} ${quote([name])} ${replace} )`;
};

const isInside = (base: string, target: string) =>
	`${target}${path.sep}`.startsWith(`${base}${path.sep}`);

/**
 * Creates `directory` below `basePath` one component at a time, so a parent
 * swapped for a link while it is being created cannot send the new directories
 * elsewhere: a missing component is made with a plain mkdir (a dangling link is
 * refused), and after each component its real path must still be inside the
 * base. A link that stays inside is followed, as before.
 */
const mkdirInside = (basePath: string, directory: string) => {
	const realBase = fs.realpathSync(basePath);
	let current = path.resolve(basePath);
	for (const part of path
		.relative(current, path.resolve(directory))
		.split(path.sep)
		.filter(Boolean)) {
		current = path.join(current, part);
		if (!fs.lstatSync(current, { throwIfNoEntry: false }))
			fs.mkdirSync(current);
		if (!isInside(realBase, fs.realpathSync(current))) {
			throw new Error(`Path escapes its base directory: ${current}`);
		}
	}
};

export const createFile = async (
	outputPath: string,
	filePath: string,
	content: string,
) => {
	try {
		const fullPath = resolveMountFilePath(outputPath, filePath);
		fs.mkdirSync(outputPath, { recursive: true });
		assertNoSymlinkEscape(outputPath, fullPath);
		if (fullPath.endsWith(path.sep) || filePath.endsWith("/")) {
			mkdirInside(outputPath, fullPath);
			return;
		}

		const directory = path.dirname(fullPath);
		mkdirInside(outputPath, directory);
		// Docker creates missing bind sources as empty directories if the stack was deployed before the mount existed
		if (fs.statSync(fullPath, { throwIfNoEntry: false })?.isDirectory()) {
			fs.rmdirSync(fullPath);
		}
		// Open without following a link in the last component (O_NOFOLLOW; not
		// available on Windows) and without truncating, then check that the parent
		// still resolves inside the files directory before a byte is written: a
		// parent swapped after the checks above is caught here, and nothing is
		// truncated or written outside.
		assertNoSymlinkEscape(outputPath, fullPath);
		const fd = fs.openSync(
			fullPath,
			fs.constants.O_WRONLY |
				fs.constants.O_CREAT |
				(fs.constants.O_NOFOLLOW ?? 0),
			0o666,
		);
		try {
			if (!isInside(fs.realpathSync(outputPath), fs.realpathSync(directory))) {
				throw new Error(`Path escapes its base directory: ${fullPath}`);
			}
			fs.ftruncateSync(fd, 0);
			fs.writeFileSync(fd, content || "");
		} finally {
			fs.closeSync(fd);
		}
	} catch (error) {
		throw error;
	}
};
export const encodeBase64 = (content: string) =>
	Buffer.from(content, "utf-8").toString("base64");

/**
 * Inline variant: the content travels inside the script, so it is only for
 * small, fixed content (the static builder's nginx.conf / Dockerfile). User
 * content (file mounts) goes through `getCreateFilesCommand`.
 */
export const getCreateFileCommand = (
	outputPath: string,
	filePath: string,
	content: string,
) => {
	const fullPath = resolveMountFilePath(outputPath, filePath);
	const guard = `
		mkdir -p ${quote([outputPath])};
		${GUARDED_FILE_WRITE_FUNCTION}`;
	if (fullPath.endsWith(path.sep) || filePath.endsWith("/")) {
		return `${guard}
		${getGuardedFileWriteCommand({ basePath: outputPath, fullPath, isDirectory: true })} || exit 1;`;
	}

	// The content comes in on standard input; the write is relative to the
	// verified directory (see GUARDED_FILE_WRITE_FUNCTION).
	// A pipe hides a failed decode, so the content is decoded once to check it
	// before anything is written.
	const encodedContent = encodeBase64(content);
	return `${guard}
		c="${encodedContent}"; echo "$c" | base64 -d > /dev/null || exit 1;
		echo "$c" | base64 -d | ${getGuardedFileWriteCommand({ basePath: outputPath, fullPath, staged: "-", replace: 2 })} || exit 1;
	`;
};

/**
 * Shell commands that create `files` under `outputPath` on the host that runs
 * them (`serverId`, or this machine when unset). A `filePath` ending in `/` is
 * a directory. File content is staged out of band (see `./staging`) and copied
 * in with `cat >`, so it never counts toward the 128 KB limit on a single shell
 * argument, no matter how many files a script creates. The staged files sit
 * next to `outputPath`, not in it: it is bind-mounted into containers.
 */
export const getCreateFilesCommand = async ({
	serverId,
	outputPath,
	files,
	replaceDirectory = false,
	deploymentId,
	onStaged,
}: {
	serverId?: string | null;
	outputPath: string;
	files: { filePath: string; content: string }[];
	/** Remove a directory that sits where a file is to be written. */
	replaceDirectory?: boolean;
} & StageOptions) => {
	const stageDirectory = path.dirname(outputPath);
	const entries = files.map((file) => {
		const fullPath = path.join(outputPath, file.filePath);
		return {
			fullPath,
			content: file.content,
			isDirectory: fullPath.endsWith(path.sep) || file.filePath.endsWith("/"),
		};
	});

	const toStage = entries.filter((entry) => !entry.isDirectory);
	const stagedPaths = toStage.map((_, index) =>
		getStagedFilePath({
			directory: stageDirectory,
			kind: "mount",
			deploymentId,
			index,
		}),
	);
	await stageFiles({
		serverId,
		directory: stageDirectory,
		files: toStage.map((entry, index) => ({
			path: stagedPaths[index] as string,
			content: entry.content,
		})),
	});
	if (stagedPaths.length > 0) onStaged?.(stagedPaths);

	// A container or a repository can plant a symlink in the files directory, and
	// `cat >` and `mkdir -p` follow it. Every entry is written by
	// GUARDED_FILE_WRITE_FUNCTION in a subshell (so a refusal runs the cleanup that
	// removes the staged files): it walks from the files directory one component
	// at a time, checking `pwd -P` after each `cd`, creates what is missing with a
	// plain `mkdir`, refuses a link as the final component and writes relative to
	// that directory, so no check and write meet on a path. The copy stays in
	// place where dd has oflag=nofollow: a bind-mounted file keeps its inode, so a
	// running container sees the new content.
	const qOutputPath = quote([outputPath]);
	const refusal = "❌ Error: Could not write a file mount";
	let stagedIndex = 0;
	let command = entries.length > 0 ? `mkdir -p ${qOutputPath};` : "";
	if (entries.length > 0) {
		command += `
		${GUARDED_FILE_WRITE_FUNCTION}`;
	}
	for (const entry of entries) {
		if (entry.isDirectory) {
			// Created component by component, relative to the verified directory.
			command += `
		{ ${getGuardedFileWriteCommand({ basePath: outputPath, fullPath: entry.fullPath, isDirectory: true })}; } || { rm -f ${quote(stagedPaths.slice(stagedIndex))}; echo "${refusal}"; exit 1; };`;
			continue;
		}
		command += `
		${getInstallStagedFileCommand({
			staged: stagedPaths[stagedIndex] as string,
			destination: entry.fullPath,
			failureMessage: refusal,
			// The checks, the cd and the write happen in one subshell, relative to the
			// verified directory (see GUARDED_FILE_WRITE_FUNCTION).
			write: getGuardedFileWriteCommand({
				basePath: outputPath,
				fullPath: entry.fullPath,
				staged: stagedPaths[stagedIndex] as string,
				replace: replaceDirectory ? 1 : 0,
			}),
			// A failed write stops the script: the rest never get consumed.
			alsoRemove: stagedPaths,
		})}
	`;
		stagedIndex++;
	}
	return command;
};

export const getServiceContainer = async (
	appName: string,
	serverId?: string | null,
) => {
	try {
		const filter = {
			status: ["running"],
			label: [`com.docker.swarm.service.name=${appName}`],
		};
		const remoteDocker = await getRemoteDocker(serverId);
		const containers = await remoteDocker.listContainers({
			filters: JSON.stringify(filter),
		});

		if (containers.length === 0 || !containers[0]) {
			return null;
		}

		const container = containers[0];

		return container;
	} catch (error) {
		throw error;
	}
};

export const getComposeContainer = async (
	compose: Compose,
	serviceName: string,
) => {
	try {
		const { appName, composeType, serverId } = compose;
		// 1. Determine the correct labels based on composeType
		const labels: string[] = [];
		if (composeType === "stack") {
			// Labels for Docker Swarm stack services
			labels.push(`com.docker.stack.namespace=${appName}`);
			labels.push(`com.docker.swarm.service.name=${appName}_${serviceName}`);
		} else {
			// Labels for Docker Compose projects (default)
			labels.push(`com.docker.compose.project=${appName}`);
			labels.push(`com.docker.compose.service=${serviceName}`);
		}
		const filter = {
			status: ["running"],
			label: labels,
		};

		const remoteDocker = await getRemoteDocker(serverId);
		const containers = await remoteDocker.listContainers({
			filters: JSON.stringify(filter),
			limit: 1,
		});

		if (containers.length === 0 || !containers[0]) {
			return null;
		}

		const container = containers[0];
		return container;
	} catch (error) {
		throw error;
	}
};

type ServiceHealthStatus = {
	status: "healthy" | "unhealthy";
	message?: string;
};

const checkSwarmServiceRunning = async (
	serviceName: string,
): Promise<ServiceHealthStatus> => {
	try {
		const service = docker.getService(serviceName);
		const info = await service.inspect();
		const replicas = info.Spec?.Mode?.Replicated?.Replicas ?? 0;
		if (replicas === 0) {
			return {
				status: "unhealthy",
				message: "Service has 0 replicas configured",
			};
		}

		// Check that at least one task is actually running
		const tasks = await docker.listTasks({
			filters: JSON.stringify({
				service: [serviceName],
				"desired-state": ["running"],
			}),
		});

		const runningTask = tasks.find((t) => t.Status?.State === "running");

		if (!runningTask) {
			const latestTask = tasks[0];
			const taskState = latestTask?.Status?.State ?? "unknown";
			return {
				status: "unhealthy",
				message: `No running tasks (current state: ${taskState})`,
			};
		}

		return { status: "healthy" };
	} catch (error) {
		return {
			status: "unhealthy",
			message: error instanceof Error ? error.message : "Service not found",
		};
	}
};

const getSwarmServiceContainerId = async (
	serviceName: string,
): Promise<string | null> => {
	try {
		const tasks = await docker.listTasks({
			filters: JSON.stringify({
				service: [serviceName],
				"desired-state": ["running"],
			}),
		});

		const runningTask = tasks.find((t) => t.Status?.State === "running");

		return runningTask?.Status?.ContainerStatus?.ContainerID ?? null;
	} catch {
		return null;
	}
};

export type SwarmStabilityResult =
	// `containerId` is the container of the last task observed in the `running`
	// state during the stability window. Callers that need to exec into the
	// freshly deployed task (post-deploy hooks) should use it instead of
	// re-resolving the container by service label: during a `start-first`
	// rolling update the outgoing and incoming tasks briefly share that label,
	// so a label lookup can return the container that is about to go away.
	// Optional because Swarm may not have populated `ContainerStatus` yet.
	{ stable: true; containerId?: string } | { stable: false; reason: string };

// Swarm task states that precede `running`; `preparing` covers the image pull.
const PRE_RUNNING_TASK_STATES = [
	"new",
	"pending",
	"assigned",
	"accepted",
	"preparing",
	"starting",
];

export const waitForSwarmServiceStable = async (
	appName: string,
	{
		serverId,
		windowMs = 60_000,
		pollMs = 5_000,
		maxWaitMs = 10 * 60_000,
		postRunningObserveMs = 30_000,
	}: {
		serverId?: string | null;
		windowMs?: number;
		pollMs?: number;
		// Upper bound (measured from the poll start) while the newest task is
		// still in a pre-running state, i.e. the node is pulling a large image.
		maxWaitMs?: number;
		// Minimum observation time after the first `running` moment of a deploy
		// whose window was extended for an image pull, so a crash-on-boot is
		// still caught.
		postRunningObserveMs?: number;
	} = {},
): Promise<SwarmStabilityResult> => {
	const remoteDocker = await getRemoteDocker(serverId);

	// Swarm timestamps (`Task.CreatedAt`, `Task.UpdatedAt`) come from the
	// target daemon's clock, which can drift from ours on remote servers.
	// Anchor the time gates to the daemon's own clock so `CreatedAt` /
	// `UpdatedAt` comparisons stay meaningful under skew. `deadline` stays
	// on our clock — it's just a local timer for the poll loop.
	let clockOffsetMs = 0;
	try {
		const info = await remoteDocker.info();
		const daemonNowMs = new Date(info.SystemTime).getTime();
		if (Number.isFinite(daemonNowMs)) {
			clockOffsetMs = daemonNowMs - Date.now();
		}
	} catch {
		// Fall back to our own clock — no worse than the pre-anchor behavior.
	}

	const pollStartMs = Date.now();
	const daemonPollStartMs = pollStartMs + clockOffsetMs;
	const baseDeadline = pollStartMs + windowMs;
	// Hard cap for the image-pull extension; never below the base window.
	const maxDeadline = pollStartMs + Math.max(windowMs, maxWaitMs);
	let deadline = baseDeadline;
	// Set once the window was stretched because the newest task is still
	// pulling/starting and nothing from this deployment has run yet.
	let extendedForPull = false;
	let lastPreRunningState: string | undefined;
	let lastPreRunningMessage = "";
	let everRunning = false;
	let lastRunningContainerId: string | undefined;
	let lastReason = "Service did not reach running state";
	// The service's current spec version (`TaskTemplate.ForceUpdate`), read from
	// the first successful inspect and then pinned for the whole wait. `null`
	// until known, and for good when the service cannot be inspected; the
	// creation-time window below is only the fallback for that case.
	let deploymentForceUpdate: number | null = null;

	while (Date.now() < deadline) {
		try {
			try {
				const service = await remoteDocker.getService(appName).inspect();
				// A failed update that Swarm rolled back (or paused) is a failed
				// deploy. Without this check a rollback that finished before our
				// first inspect would pin the previous version below and report
				// the rolled-back tasks as this deployment's. Swarm clears the
				// update status when a new spec is accepted, so a rollback or
				// pause here belongs to the update that was just issued.
				const updateState = service?.UpdateStatus?.State;
				if (
					updateState === "rollback_started" ||
					updateState === "rollback_completed" ||
					updateState === "paused"
				) {
					const detail = service?.UpdateStatus?.Message;
					return {
						stable: false,
						reason: detail
							? `Service update ${updateState}: ${detail}`
							: `Service update ${updateState}`,
					};
				}
				if (deploymentForceUpdate === null) {
					const forceUpdate = Number(
						service?.Spec?.TaskTemplate?.ForceUpdate ?? 0,
					);
					if (Number.isFinite(forceUpdate)) {
						deploymentForceUpdate = forceUpdate;
					}
				}
			} catch {
				// Keep the creation-time fallback; retried on the next poll.
			}
			const tasks = await remoteDocker.listTasks({
				filters: JSON.stringify({ service: [appName] }),
			});

			// Look for failed/rejected tasks anywhere in the current task set —
			// after a rollback the failed task's DesiredState is moved to
			// "shutdown", so filtering by desired-state would hide it. Restrict
			// to failures updated since we started polling to avoid triggering
			// on stale history from previous deploys that Swarm still retains.
			const recentlyFailed = tasks.find(
				(t) =>
					(t.Status?.State === "failed" || t.Status?.State === "rejected") &&
					new Date(t.UpdatedAt ?? 0).getTime() >= daemonPollStartMs,
			);
			if (recentlyFailed) {
				const state = recentlyFailed.Status?.State;
				const message =
					recentlyFailed.Status?.Err || recentlyFailed.Status?.Message || "";
				return {
					stable: false,
					reason: message
						? `Task ${state}: ${message}`
						: `Task entered ${state} state`,
				};
			}

			// Stability counts must exclude:
			//   1. tasks Swarm has already marked for shutdown (the outgoing
			//      task once the rolling update has flipped it), and
			//   2. tasks that belong to an earlier version of the service — Swarm
			//      briefly keeps the outgoing task at DesiredState="running"
			//      while the new task boots, so filtering on DesiredState alone
			//      still lets the outgoing task set `everRunning=true`, and the
			//      subsequent handover (outgoing → shutdown, incoming still
			//      starting) then trips the "restarted after running" branch.
			// Every Dokploy deploy bumps `TaskTemplate.ForceUpdate`, and Swarm
			// copies the service's value into `Spec.ForceUpdate` of each task it
			// creates for that spec. Matching on it identifies this deployment's
			// tasks however long ago they were created: a slow image pull or a
			// slow connection to a remote daemon can put our poll start well past
			// the task's creation time. Only when the service cannot be inspected
			// do we fall back to a creation-time window (with a small leeway so a
			// task created in the sub-second between the service update call and
			// our first Date.now() still counts).
			const CREATED_AT_LEEWAY_MS = 5_000;
			const active = tasks.filter((t) => {
				if (t.DesiredState !== "running") return false;
				if (deploymentForceUpdate !== null) {
					return Number(t.Spec?.ForceUpdate ?? 0) === deploymentForceUpdate;
				}
				return (
					new Date(t.CreatedAt ?? 0).getTime() >=
					daemonPollStartMs - CREATED_AT_LEEWAY_MS
				);
			});
			const sorted = [...active].sort((a, b) => {
				const at = new Date(a.UpdatedAt ?? 0).getTime();
				const bt = new Date(b.UpdatedAt ?? 0).getTime();
				return bt - at;
			});
			const latest = sorted[0];
			const state = latest?.Status?.State;
			const message = latest?.Status?.Err || latest?.Status?.Message || "";
			const runningCount = active.filter(
				(t) => t.Status?.State === "running",
			).length;
			const startingCount = active.filter((t) =>
				PRE_RUNNING_TASK_STATES.includes(t.Status?.State ?? ""),
			).length;

			const latestIsPreRunning = PRE_RUNNING_TASK_STATES.includes(state ?? "");
			if (runningCount === 0 && !everRunning && latestIsPreRunning) {
				// Nothing from this deployment has run yet and the newest task is
				// still pulling/starting (a large image from the registry can take
				// well over the base window). Keep waiting, bounded by maxWaitMs.
				extendedForPull = true;
				lastPreRunningState = state;
				lastPreRunningMessage = message;
				deadline = maxDeadline;
			}

			if (runningCount > 0) {
				if (!everRunning && extendedForPull) {
					// First running moment after an extended wait: observe for at
					// least `postRunningObserveMs` so a crash-on-boot is still
					// caught, without ever shrinking the original window.
					deadline = Math.max(baseDeadline, Date.now() + postRunningObserveMs);
				}
				everRunning = true;
				// `sorted` is the active task set newest-first, so this tracks the
				// most recently updated running task — the one this deployment
				// just brought up.
				const newestRunning = sorted.find((t) => t.Status?.State === "running");
				const containerId = newestRunning?.Status?.ContainerStatus?.ContainerID;
				if (containerId) {
					lastRunningContainerId = containerId;
				}
			} else if (everRunning && startingCount > 0) {
				return {
					stable: false,
					reason: message
						? `Container restarted after running: ${message}`
						: "Container restarted after reaching running state",
				};
			}

			lastReason =
				active.length === 0
					? "No tasks from this deployment found"
					: message
						? `Latest task state: ${state ?? "unknown"} (${message})`
						: `Latest task state: ${state ?? "unknown"}`;
		} catch (error) {
			lastReason =
				error instanceof Error ? error.message : "Failed to inspect service";
		}

		await new Promise((resolve) => setTimeout(resolve, pollMs));
	}

	if (everRunning) {
		// Spread rather than always setting the key so existing callers (and
		// their `toEqual({ stable: true })` assertions) see an unchanged shape
		// when Swarm never reported a container id.
		return {
			stable: true,
			...(lastRunningContainerId
				? { containerId: lastRunningContainerId }
				: {}),
		};
	}
	if (extendedForPull) {
		return {
			stable: false,
			reason: `Task still ${lastPreRunningState ?? "starting"} (image pull) after ${Math.max(windowMs, maxWaitMs)}ms${
				lastPreRunningMessage ? `: ${lastPreRunningMessage}` : ""
			}`,
		};
	}
	return { stable: false, reason: lastReason };
};

export class ServiceConvergenceError extends Error {}

export const waitForSwarmServiceConvergence = async (
	appName: string,
	serverId?: string | null,
	options?: { timeoutMs?: number; intervalMs?: number },
): Promise<void> => {
	const timeoutMs = options?.timeoutMs ?? 45_000;
	const intervalMs = options?.intervalMs ?? 2_000;
	const remoteDocker = await getRemoteDocker(serverId);
	const service = remoteDocker.getService(appName);
	const deadline = Date.now() + timeoutMs;

	let lastState = "unknown";
	while (true) {
		const info = await service.inspect();
		const desiredTasksCount = info.Spec?.Mode?.Replicated?.Replicas ?? 1;

		const tasks = await remoteDocker.listTasks({
			filters: JSON.stringify({ service: [appName] }),
		});
		const currentTasks = tasks.filter(
			(task) => task.DesiredState === "running",
		);
		const runningTasksCount = currentTasks.filter(
			(task) => task.Status?.State === "running",
		).length;

		if (runningTasksCount >= desiredTasksCount) {
			return;
		}

		const failedTask = currentTasks.find((task) =>
			["failed", "rejected"].includes(task.Status?.State ?? ""),
		);
		lastState =
			failedTask?.Status?.Err ??
			failedTask?.Status?.State ??
			currentTasks[0]?.Status?.State ??
			lastState;

		if (Date.now() >= deadline) {
			throw new ServiceConvergenceError(
				`Service ${appName} did not converge within ${timeoutMs}ms: ${runningTasksCount}/${desiredTasksCount} tasks running (last state: ${lastState})`,
			);
		}

		await new Promise((resolve) => setTimeout(resolve, intervalMs));
	}
};

export const checkPostgresHealth = async (): Promise<ServiceHealthStatus> => {
	const serviceCheck = await checkSwarmServiceRunning("dokploy-postgres");
	if (serviceCheck.status === "unhealthy") {
		return serviceCheck;
	}

	// Verify PostgreSQL actually accepts connections
	const containerId = await getSwarmServiceContainerId("dokploy-postgres");
	if (!containerId) {
		return { status: "unhealthy", message: "Could not find running container" };
	}

	try {
		const exec = await docker.getContainer(containerId).exec({
			Cmd: ["pg_isready", "-U", "dokploy"],
			AttachStdout: true,
			AttachStderr: true,
		});
		const stream = await exec.start({});

		const output = await new Promise<string>((resolve) => {
			let data = "";
			stream.on("data", (chunk: Buffer) => {
				data += chunk.toString();
			});
			stream.on("end", () => resolve(data));
		});

		const inspectResult = await exec.inspect();
		if (inspectResult.ExitCode !== 0) {
			return {
				status: "unhealthy",
				message: `PostgreSQL not ready: ${output.trim()}`,
			};
		}

		return { status: "healthy" };
	} catch (error) {
		return {
			status: "unhealthy",
			message:
				error instanceof Error ? error.message : "Failed to check PostgreSQL",
		};
	}
};

export const checkTraefikHealth = async (): Promise<ServiceHealthStatus> => {
	// Traefik can run as a standalone container or a swarm service
	try {
		const container = docker.getContainer("dokploy-traefik");
		const info = await container.inspect();
		if (!info.State.Running) {
			return {
				status: "unhealthy",
				message: "Container is not running",
			};
		}
		return { status: "healthy" };
	} catch {
		// Not a standalone container, check as swarm service
		return checkSwarmServiceRunning("dokploy-traefik");
	}
};
