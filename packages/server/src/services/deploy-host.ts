import { deploySourceTypeOf } from "./gha-connect/provider";

/**
 * Which host an application deploy runs and logs on (T-25329).
 *
 * An application whose source is a prebuilt Docker image (a GitHub Actions
 * service reads as one) builds nothing: the service pulls the image on the
 * host that serves it. So its deploy has no reason to open a connection to the
 * application's build server, and while that server is down every deploy and
 * every rollback of such a service failed on the SSH connection to it.
 *
 * It uses the build server only when something really runs there:
 * - an enforced build policy names one, or
 * - the rollback registry push is active (`rollbackRegistry && rollbackActive`,
 *   see utils/cluster/upload.ts), which pushes from the host that ran the deploy.
 *
 * Every other source type keeps `buildServerId || serverId`. Pure on purpose: no
 * database and no imports beyond the source type mapping, so the deploy path, the
 * live GitHub Actions registration and the tests all read the same rule.
 */
export interface DeployHostApplication {
	/** Raw or as the deploy reads it (`asDeployable`); a `github-actions` service maps to `docker`. */
	sourceType: string;
	serverId?: string | null;
	buildServerId?: string | null;
	rollbackActive?: boolean | null;
	/** The linked registry (relation) or only its id: either one says a registry is linked. */
	rollbackRegistry?: unknown;
	rollbackRegistryId?: string | null;
}

/** What an enforced build policy decided; only the host it forces matters here. */
export interface DeployHostPolicy {
	buildServerId?: string | null;
}

/** True for an application that runs a prebuilt image: nothing to build or clone. */
export const isPrebuiltImageApplication = (
	application: Pick<DeployHostApplication, "sourceType">,
): boolean =>
	deploySourceTypeOf("application", application.sourceType) === "docker";

/** The rollback registry push: the one thing a prebuilt-image deploy still runs on a build host. */
export const pushesRollbackImage = (
	application: Pick<
		DeployHostApplication,
		"rollbackActive" | "rollbackRegistry" | "rollbackRegistryId"
	>,
): boolean =>
	Boolean(
		application.rollbackActive &&
			(application.rollbackRegistry || application.rollbackRegistryId),
	);

/**
 * True when this deploy must run and log on the serving host and never touch the
 * application's build server: a prebuilt-image application, no build server forced
 * by the policy, and no rollback registry push.
 */
export const deploysOnServingHost = (
	application: DeployHostApplication,
	buildPolicy?: DeployHostPolicy | null,
): boolean =>
	isPrebuiltImageApplication(application) &&
	!buildPolicy?.buildServerId &&
	!pushesRollbackImage(application);

/**
 * The host the deploy script and its log run on: the build server the policy forced,
 * else the application's build server, else the serving host; for a prebuilt image
 * (see `deploysOnServingHost`) the serving host alone. Null is the Dokploy host.
 */
export const resolveDeployHost = (
	application: DeployHostApplication,
	buildPolicy?: DeployHostPolicy | null,
): string | null => {
	if (deploysOnServingHost(application, buildPolicy)) {
		return application.serverId || null;
	}
	return (
		buildPolicy?.buildServerId ||
		application.buildServerId ||
		application.serverId ||
		null
	);
};
