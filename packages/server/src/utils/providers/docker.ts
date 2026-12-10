import {
	getGhcrConfigDirRemovalCommandForPath,
	loginGhcrForApplication,
} from "@dokploy/server/services/github-deployments/registry-auth";
import { findRegistryByIdWithCredentials } from "@dokploy/server/services/registry";
import { quote } from "shell-quote";
import { getECRAuthToken } from "../aws/ecr";
import type { ApplicationNested } from "../builders";
import { shSingleQuote } from "../builders/remote-build-cancel";
import { registryUrlMatchesImage } from "../docker/registry-auth-clear";
import {
	dockerWithConfig,
	getRegistryConfigDir,
} from "../process/dockerConfig";
import { runDockerLogin } from "../process/dockerLogin";

export const buildRemoteDocker = async (
	application: ApplicationNested,
	serverId: string | null | undefined,
) => {
	const {
		registryUrl,
		dockerImage,
		username,
		password,
		registry,
		buildRegistry,
	} = application;

	try {
		if (!dockerImage) {
			throw new Error("Docker image not found");
		}
		let command = `
echo ${quote([`Pulling ${dockerImage}`])};
		`;

		// An attached registry logs in to its own docker config, so another
		// registry on the same URL cannot replace the login before the pull. The
		// service itself is created with the registry's authconfig, not this login.
		let configDir: string | undefined;
		// Set only for the GitHub Deployments login: its dir holds a GitHub token
		// and is deleted as soon as the pull has ended (it has no other use).
		let removeConfigDir = "";
		let removal: string | null = null;

		// The registry whose login the pull uses, in the order getAuthConfig gives the
		// swarm pull: the attached registry, then the application's own username and
		// password, then the build registry when the image this script pulls (`dockerImage`,
		// never the pinned `buildPolicyImage`) lives there (a service
		// cut over to GitHub Actions keeps an old buildRegistryId while its image is
		// on ghcr.io). The pull runs on the serving host, which has no login of the
		// build registry of its own (T-25329).
		const pullRegistry =
			registry ??
			(!(username && password) &&
			buildRegistry &&
			registryUrlMatchesImage(buildRegistry.registryUrl, dockerImage)
				? buildRegistry
				: null);

		// Handle ECR authentication
		if (pullRegistry?.registryType === "awsEcr") {
			const { password: ecrPassword } = await getECRAuthToken({
				awsAccessKeyId: pullRegistry.awsAccessKeyId || "",
				awsSecretAccessKey: pullRegistry.awsSecretAccessKey || "",
				awsRegion: pullRegistry.awsRegion || "",
			});
			// Logged in ahead of the script, on the host that will run it: the
			// token travels on stdin, never in the script's command line.
			configDir = getRegistryConfigDir(pullRegistry.registryId, !!serverId);
			await runDockerLogin(
				{
					registryType: "awsEcr",
					registryUrl: pullRegistry.registryUrl,
					ecrAuthPassword: ecrPassword,
					configDir,
				},
				serverId,
			);
		} else if (pullRegistry) {
			// Standard registry attached to the application: pull with its
			// stored credentials (loaded on demand because the fork excludes
			// registry passwords from relational queries).
			const r = await findRegistryByIdWithCredentials(pullRegistry.registryId);
			if (r.username && r.password) {
				configDir = getRegistryConfigDir(pullRegistry.registryId, !!serverId);
				await runDockerLogin(
					{
						configDir,
						registryType: pullRegistry.registryType ?? "cloud",
						registryUrl: r.registryUrl,
						username: r.username,
						password: r.password,
					},
					serverId,
				);
			}
		} else if (username && password) {
			await runDockerLogin(
				{ registryType: "cloud", registryUrl, username, password },
				serverId,
			);
		} else {
			// T-12166: a service that follows GitHub Deployments pulls a private
			// ghcr.io image of the watched owner with the GitHub login it is
			// connected through. The login goes to a docker config dir of the
			// watch, never to the host's default one, and only this pull uses it.
			configDir = await loginGhcrForApplication(
				application.applicationId,
				dockerImage,
				serverId,
			);
			removal = getGhcrConfigDirRemovalCommandForPath(configDir);
			if (removal) removeConfigDir = `${removal};`;
		}

		// The dir holds a GitHub token. A cancel ends the pull by signalling its whole
		// session, so the removal below never runs after one: a trap removes the dir on
		// every way out (exit, hangup, interrupt, terminate; the signal handlers exit
		// so the script does not carry on, and that exit runs the EXIT trap). Once the
		// pull is over the dir is removed in line, as before, and the traps are cleared
		// so they neither run the removal twice nor reach the rest of the script.
		const guard = removal
			? [
					`trap ${shSingleQuote(removal)} EXIT`,
					"trap 'exit 129' HUP",
					"trap 'exit 130' INT",
					"trap 'exit 143' TERM",
				].join("\n")
			: "";
		const release = removal ? "trap - EXIT HUP INT TERM;" : "";

		command += `
${guard}
${dockerWithConfig(configDir)} pull ${quote([dockerImage])} 2>&1 || {
  echo "❌ Pulling image failed";
  ${removeConfigDir}
  ${release}
  exit 1;
}
${removeConfigDir}
${release}

echo "✅ Pulling image completed.";
`;
		return command;
	} catch (error) {
		throw error;
	}
};
