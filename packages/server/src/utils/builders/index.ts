import { db } from "@dokploy/server/db";
import { applications, domains } from "@dokploy/server/db/schema";
import { ghcrAuthConfigForApplication } from "@dokploy/server/services/github-deployments/registry-auth";
import { resolveServiceNetworks } from "@dokploy/server/services/network";
import { findRegistryByIdWithCredentials } from "@dokploy/server/services/registry";
import { assertVolumeMountsBound } from "@dokploy/server/services/volume-binding";
import type { InferResultType } from "@dokploy/server/types/with";
import type { CreateServiceOptions } from "dockerode";
import { eq } from "drizzle-orm";
import { quote } from "shell-quote";
import { getECRAuthToken } from "../aws/ecr";
import { getRegistryTag, uploadImageRemoteCommand } from "../cluster/upload";
import { buildDokployLabels } from "../docker/dokploy-labels";
import {
	anonymousRegistryAuth,
	registryUrlMatchesImage,
} from "../docker/registry-auth-clear";
import { removeStagedFiles, type StageOptions } from "../docker/staging";
import {
	getSwarmServiceUpdateTimeoutMs,
	waitForSwarmServiceUpdate,
} from "../docker/swarm-update";
import {
	calculateResources,
	generateBindMounts,
	generateConfigContainer,
	generateFileMounts,
	generateShmMount,
	generateVolumeMounts,
	getPredefinedEnvVariables,
	mergePredefinedEnvVariables,
	prepareEnvironmentVariables,
} from "../docker/utils";
import { sleep } from "../process/execAsync";
import { getRemoteDocker } from "../servers/remote-docker";
import { withResolvedVaultRefs } from "../vault";
import { getBuildPathGuardCommand } from "./build-path-guard";
import { getDockerCommand } from "./docker-file";
import { getHerokuCommand } from "./heroku";
import { getNixpacksCommand } from "./nixpacks";
import { getPaketoCommand } from "./paketo";
import { getRailpackCommand } from "./railpack";
import { getStaticCommand } from "./static";

// NIXPACKS codeDirectory = where is the path of the code directory
// HEROKU codeDirectory = where is the path of the code directory
// PAKETO codeDirectory = where is the path of the code directory
// DOCKERFILE codeDirectory = where is the exact path of the (Dockerfile)
export type ApplicationNested = InferResultType<
	"applications",
	{
		mounts: true;
		security: true;
		redirects: true;
		ports: true;
		registry: { columns: { password: false } };
		buildRegistry: { columns: { password: false } };
		rollbackRegistry: { columns: { password: false } };
		deployments: true;
		environment: { with: { project: true } };
	}
> & {
	/**
	 * Fork field (build-policy): when an enforced remote build published an
	 * image, the deploy is pinned to `<repository>@sha256:…` instead of the
	 * mutable tag. Set by `prepareBuildPolicyDeploy`, read by `getImageName`.
	 * See services/build-policy/README.md.
	 */
	buildPolicyImage?: string | null;
};

export const getBuildCommand = async (
	rawApplication: ApplicationNested,
	serverId: string | null | undefined,
	options: StageOptions = {},
) => {
	const application = await withResolvedVaultRefs(rawApplication);
	let command = "";

	// Env files staged for the build are written on the host that runs it. If a
	// later step fails before the script runs, they are not left behind.
	const staged: string[] = [];
	const stageOptions = {
		...options,
		serverId,
		onStaged: (paths: string[]) => {
			staged.push(...paths);
			options.onStaged?.(paths);
		},
	};

	try {
		if (application.sourceType !== "docker") {
			const { buildType } = application;
			switch (buildType) {
				case "nixpacks":
					command = await getNixpacksCommand(application, stageOptions);
					break;
				case "heroku_buildpacks":
					command = await getHerokuCommand(application, stageOptions);
					break;
				case "paketo_buildpacks":
					command = await getPaketoCommand(application, stageOptions);
					break;
				case "static":
					command = await getStaticCommand(application, stageOptions);
					break;
				case "dockerfile":
					command = await getDockerCommand(application, stageOptions);
					break;
				case "railpack":
					command = await getRailpackCommand(application, stageOptions);
					break;
			}
			// Runs on the build host after the clone, before any build step.
			command =
				getBuildPathGuardCommand(
					application,
					staged.length > 0 ? `rm -f ${quote(staged)};` : "",
				) + command;
		}

		if (
			application.registry ||
			application.buildRegistry ||
			application.rollbackRegistry
		) {
			command += await uploadImageRemoteCommand(application, serverId);
		}
	} catch (error) {
		await removeStagedFiles(serverId, staged);
		throw error;
	}

	return command;
};

/**
 * Builds a map of `serviceName -> public URL` for every other application in the
 * same environment that has a domain, so env vars can reference a sibling's URL
 * via `${{service.<name>.fqdn}}`. Skips the DB query entirely when the env has no
 * such reference. When a service has multiple domains, its first domain is used.
 */
export const buildServiceFqdnMap = async (
	application: ApplicationNested,
): Promise<Record<string, string>> => {
	if (!application.env?.includes("${{service.")) {
		return {};
	}
	const siblings = await db.query.applications.findMany({
		where: eq(applications.environmentId, application.environmentId),
		with: { domains: true },
	});
	const map: Record<string, string> = {};
	for (const sibling of siblings) {
		const domain = sibling.domains?.[0];
		if (domain?.host) {
			map[sibling.name] = `${domain.https ? "https" : "http"}://${domain.host}`;
		}
	}
	return map;
};

export const mechanizeDockerContainer = async (
	rawApplication: ApplicationNested,
) => {
	const application = await withResolvedVaultRefs(rawApplication);
	const {
		appName,
		env,
		mounts,
		cpuLimit,
		memoryLimit,
		memoryReservation,
		cpuReservation,
		shmSize,
		command,
		args,
		ports,
	} = application;

	const resources = calculateResources({
		memoryLimit,
		memoryReservation,
		cpuLimit,
		cpuReservation,
	});

	// Deploy fails closed on a mount whose volume name belongs to somebody else.
	await assertVolumeMountsBound(mounts, {
		serviceType: "application",
		serviceId: application.applicationId,
	});
	const volumesMount = generateVolumeMounts(mounts);

	const resolvedNetworks = await resolveServiceNetworks(application);

	const {
		HealthCheck,
		RestartPolicy,
		Placement,
		Labels,
		Mode,
		RollbackConfig,
		UpdateConfig,
		StopGracePeriod,
		EndpointSpec,
		Ulimits,
		LogDriver,
	} = generateConfigContainer(application);

	const bindsMount = generateBindMounts(mounts);
	const filesMount = generateFileMounts(appName, application);

	// Inject Dokploy-provided predefined variables (DOKPLOY_FQDN, DOKPLOY_URL,
	// ...) derived from the app's primary domain and identity. When an app has
	// multiple domains the first is used as its primary. Implements
	// Dokploy/dokploy#3829 (backend-only, no schema change).
	const applicationDomains = await db.query.domains.findMany({
		where: eq(domains.applicationId, application.applicationId),
	});
	const predefinedEnv = getPredefinedEnvVariables(
		application,
		applicationDomains[0] ?? null,
	);
	const serviceFqdns = await buildServiceFqdnMap(application);
	const envVariables = prepareEnvironmentVariables(
		mergePredefinedEnvVariables(predefinedEnv, env),
		application.environment.project.env,
		application.environment.env,
		serviceFqdns,
	);

	const image = await getImageName(application);
	// No credentials for this image: send an explicit anonymous auth so swarm
	// replaces, not keeps, the registry auth stored on the service (T-15783).
	const authConfig =
		(await getAuthConfig(application)) ?? anonymousRegistryAuth(image);
	const docker = await getRemoteDocker(application.serverId);

	const settings: CreateServiceOptions = {
		authconfig: authConfig,
		Name: appName,
		TaskTemplate: {
			ContainerSpec: {
				HealthCheck,
				Image: image,
				Env: envVariables,
				Mounts: [
					...volumesMount,
					...bindsMount,
					...filesMount,
					...generateShmMount(shmSize, [
						...volumesMount,
						...bindsMount,
						...filesMount,
					]),
				],
				...(StopGracePeriod !== null &&
					StopGracePeriod !== undefined && { StopGracePeriod }),
				...(command && {
					Command: command.split(" "),
				}),
				...(args &&
					args.length > 0 && {
						Args: args,
					}),
				...(Ulimits && { Ulimits }),
				Labels: {
					...Labels,
					...buildDokployLabels({
						organizationId: application.environment.project.organizationId,
						projectId: application.environment.projectId,
						projectName: application.environment.project.name,
						environmentId: application.environmentId,
						environmentName: application.environment.name,
						applicationId: application.applicationId,
						applicationName: application.name,
					}),
				},
			},
			...(LogDriver && { LogDriver }),
			Networks: resolvedNetworks,
			RestartPolicy,
			Placement,
			Resources: {
				...resources,
			},
		},
		Mode,
		RollbackConfig,
		EndpointSpec: EndpointSpec
			? EndpointSpec
			: {
					Ports: ports.map((port) => ({
						PublishMode: port.publishMode,
						Protocol: port.protocol,
						TargetPort: port.targetPort,
						PublishedPort: port.publishedPort,
					})),
				},
		UpdateConfig,
	};

	const service = docker.getService(appName);
	const inspect = await service.inspect().catch((error) => {
		console.log(error);
		return null;
	});
	const forceUpdate = inspect
		? Number(inspect.Spec.TaskTemplate.ForceUpdate ?? 0) + 1
		: 0;
	const hadRunningTasks = inspect
		? await docker
				.listTasks({
					filters: JSON.stringify({
						service: [appName],
						"desired-state": ["running"],
					}),
				})
				.then((tasks) => tasks.length > 0)
				.catch(() => true)
		: false;

	if (inspect) {
		await service.update({
			version: Number(inspect.Version.Index),
			...settings,
			// Dokploy sets no service-level labels of its own. A service update
			// replaces the whole spec, so labels added outside Dokploy (e.g.
			// traefik.* for the Swarm provider) are dropped unless carried over.
			Labels: inspect.Spec?.Labels ?? {},
			TaskTemplate: {
				...settings.TaskTemplate,
				ForceUpdate: forceUpdate,
			},
		});
	} else {
		// Pass the auth explicitly: dockerode's one-argument createService(opts)
		// takes `opts` itself as the auth object, not `opts.authconfig`.
		await docker.createService(authConfig, settings);
	}

	// Swarm only reports a task it can't place (e.g. insufficient resources) on the task itself.
	const deadline = Date.now() + 3000;
	while (Date.now() < deadline) {
		const tasks = await docker.listTasks({
			filters: JSON.stringify({
				service: [appName],
				"desired-state": ["running"],
			}),
		});
		const newTasks = tasks.filter(
			(task) => (task.Spec?.ForceUpdate ?? 0) === forceUpdate,
		);
		const unscheduled = newTasks.find(
			(task) => task.Status?.State === "pending" && task.Status?.Err,
		);
		if (unscheduled) {
			throw new Error(
				`Swarm could not start the new version: ${unscheduled.Status.Err}. Lower the memory/CPU reservation or free resources on the server.`,
			);
		}
		const scheduled =
			newTasks.length > 0 &&
			newTasks.every(
				(task) => !["new", "allocated", "pending"].includes(task.Status?.State),
			);
		if (scheduled) break;
		await sleep(300);
	}

	if (
		!inspect ||
		!hadRunningTasks ||
		settings.Mode?.ReplicatedJob ||
		settings.Mode?.GlobalJob
	) {
		return;
	}

	await waitForSwarmServiceUpdate(docker, service, {
		expectedForceUpdate: forceUpdate,
		previousVersion: Number(inspect.Version.Index),
		timeoutMs: getSwarmServiceUpdateTimeoutMs({
			replicas:
				settings.Mode?.Replicated?.Replicas ??
				inspect.ServiceStatus?.DesiredTasks ??
				1,
			rollbackConfig: settings.RollbackConfig,
			updateConfig: settings.UpdateConfig,
		}),
	});
};

const getImageName = async (application: ApplicationNested) => {
	// >>> build-policy hook: deploy by digest.
	// See packages/server/src/services/build-policy/README.md
	if (application.buildPolicyImage) return application.buildPolicyImage;
	// <<< build-policy hook
	const { appName, sourceType, dockerImage, registry, buildRegistry } =
		application;
	const imageName = `${appName}:latest`;
	if (sourceType === "docker") {
		return dockerImage || "ERROR-NO-IMAGE-PROVIDED";
	}

	if (registry) {
		const r = await findRegistryByIdWithCredentials(registry.registryId);
		return getRegistryTag(r, imageName);
	}
	if (buildRegistry) {
		const r = await findRegistryByIdWithCredentials(buildRegistry.registryId);
		return getRegistryTag(r, imageName);
	}

	return imageName;
};

type RegistryForAuth = NonNullable<
	ApplicationNested["registry"] | ApplicationNested["buildRegistry"]
>;

const authFromRegistry = async (reg: RegistryForAuth) => {
	if (reg.registryType === "awsEcr") {
		const token = await getECRAuthToken({
			awsAccessKeyId: reg.awsAccessKeyId || "",
			awsSecretAccessKey: reg.awsSecretAccessKey || "",
			awsRegion: reg.awsRegion || "",
		});
		return {
			password: token.password,
			username: "AWS",
			serveraddress: reg.registryUrl || "",
		};
	}
	const r = await findRegistryByIdWithCredentials(reg.registryId);
	return {
		password: r.password,
		username: r.username,
		serveraddress: r.registryUrl,
	};
};

/**
 * Credentials the swarm service pulls its image with. Order for a Docker image
 * source: registry, then username/password, then the build registry (a pinned
 * digest deploy passes `registry: null, buildRegistry: <pull registry>`), then
 * the GitHub login for ghcr.io, else undefined. `mechanizeDockerContainer`
 * turns undefined into an anonymous auth (T-15783).
 */
export const getAuthConfig = async (application: ApplicationNested) => {
	const {
		registry,
		buildRegistry,
		username,
		password,
		sourceType,
		registryUrl,
	} = application;

	if (sourceType === "docker") {
		if (registry) return await authFromRegistry(registry);
		if (username && password) {
			return { password, username, serveraddress: registryUrl || "" };
		}
		// The build registry's credentials only go to an image hosted there. A
		// service cut over to GitHub Actions keeps its old buildRegistryId while
		// the release image lives on ghcr.io, and must not offer it those.
		if (
			buildRegistry &&
			registryUrlMatchesImage(
				buildRegistry.registryUrl,
				application.buildPolicyImage || application.dockerImage,
			)
		) {
			return await authFromRegistry(buildRegistry);
		}
	} else if (registry) {
		return await authFromRegistry(registry);
	} else if (buildRegistry) {
		return await authFromRegistry(buildRegistry);
	}

	// A service that follows GitHub Deployments (T-12166) pulls a private
	// ghcr.io image with the GitHub login it is connected through. The token is
	// read here, at pull time, and is never stored on the application.
	if (sourceType === "docker" && application.applicationId) {
		return await ghcrAuthConfigForApplication(
			application.applicationId,
			application.dockerImage,
		);
	}

	return undefined;
};
