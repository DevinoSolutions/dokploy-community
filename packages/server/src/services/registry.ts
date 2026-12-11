import { db } from "@dokploy/server/db";
import {
	type apiCreateRegistry,
	type RegistryLoginData,
	registry,
	server,
} from "@dokploy/server/db/schema";
import { getRegistryConfigDir } from "@dokploy/server/utils/process/dockerConfig";
import { runDockerLogin } from "@dokploy/server/utils/process/dockerLogin";
import { ExecError } from "@dokploy/server/utils/process/ExecError";
import {
	execAsync,
	execAsyncRemote,
} from "@dokploy/server/utils/process/execAsync";
import { TRPCError } from "@trpc/server";
import { eq } from "drizzle-orm";
import type { z } from "zod";
import { IS_CLOUD } from "../constants";
import { getECRAuthToken } from "../utils/aws/ecr";

export type Registry = typeof registry.$inferSelect;

function shEscape(s: string | undefined): string {
	if (!s) return "''";
	return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * Docker keeps one login per registry host in a config. Docker Hub answers to
 * several names (a blank URL included), so they count as one host here.
 */
const DOCKER_HUB_HOSTS = new Set([
	"",
	"docker.io",
	"index.docker.io",
	"registry-1.docker.io",
	"index.docker.io/v1",
]);

export const registryLoginHostKey = (
	registryUrl: string | null | undefined,
) => {
	const host = (registryUrl ?? "")
		.trim()
		.toLowerCase()
		.replace(/^https?:\/\//, "")
		.replace(/\/+$/, "");
	return DOCKER_HUB_HOSTS.has(host) ? "docker.io" : host;
};

/**
 * How long one registry login of a compose deploy may take. A registry that
 * does not answer must not hold the deploy: the login is ended (killed on this
 * host, `timeout` on a remote one) and the deploy goes on, logging why, as it
 * does after a failed login.
 */
export const ORGANIZATION_REGISTRY_LOGIN_TIMEOUT_MS = 60_000;
/** Backstop over the killed login, for an SSH channel that never closes. */
const LOGIN_BACKSTOP_GRACE_MS = 10_000;
export const ORGANIZATION_REGISTRY_LOGIN_BACKSTOP_MS =
	ORGANIZATION_REGISTRY_LOGIN_TIMEOUT_MS + LOGIN_BACKSTOP_GRACE_MS;
/**
 * How long a login waits for another login on the same host to finish before
 * it is skipped. Wait plus login stay bounded, so a queue cannot hold a deploy.
 */
export const ORGANIZATION_REGISTRY_LOGIN_WAIT_MS = 60_000;

const withDeadline = async <T>(
	work: Promise<T>,
	ms: number,
	onTimeout: () => Error,
): Promise<T> => {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			work,
			new Promise<never>((_, reject) => {
				timer = setTimeout(() => reject(onTimeout()), ms);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
};

const loginTimeoutError = () =>
	new Error(
		`no answer after ${ORGANIZATION_REGISTRY_LOGIN_TIMEOUT_MS / 1000} s`,
	);

/**
 * Logins of different deploys on one host write the same default docker
 * config; run them one after another. Each host keeps a promise chain: a login
 * waits for the one before it (bounded), runs, then lets the next one go. A
 * login that gives up waiting still holds its place until the one before it
 * ends, so the order is kept.
 */
const hostLoginChains = new Map<string, Promise<void>>();

const withHostLoginLock = async (
	hostKey: string,
	login: () => Promise<void>,
): Promise<"done" | "busy"> => {
	const previous = hostLoginChains.get(hostKey) ?? Promise.resolve();
	let release = () => {};
	const mine = new Promise<void>((resolve) => {
		release = resolve;
	});
	const chain = previous.then(() => mine);
	hostLoginChains.set(hostKey, chain);
	try {
		const acquired = await withDeadline(
			previous.then(() => true),
			ORGANIZATION_REGISTRY_LOGIN_WAIT_MS,
			() => new Error("busy"),
		).catch(() => false);
		if (!acquired) return "busy";
		await login();
		return "done";
	} finally {
		release();
		if (hostLoginChains.get(hostKey) === chain) {
			hostLoginChains.delete(hostKey);
		}
	}
};

/**
 * Logs the host that runs a compose deploy (`serverId`, this host without one)
 * in to the organization's saved registries before the pull / up, so a compose
 * that names a private image no longer needs a manual `docker login` on that
 * host (upstream #6134). The login goes to the host's default docker config,
 * which `docker compose pull` and `stack deploy --with-registry-auth` read.
 *
 * Fork rules on top of upstream's:
 * - The password travels on stdin (runDockerLogin) and an ECR registry logs in
 *   with a fresh auth token, as every other fork login does.
 * - A registry host that several registries of the organization share is
 *   skipped. The default config holds one login per host, and the fork never
 *   lets one account replace another's login there (see loginDockerRegistry):
 *   that host keeps whatever login it already has, as before this sync.
 * - A failed login is written to the deployment log and never fails the
 *   deploy; nor does a log write that fails.
 */
export const loginOrganizationRegistries = async (
	organizationId: string,
	serverId: string | null,
	logPath: string,
) => {
	const writeLog = async (line: string) => {
		const command = `echo ${shEscape(line)} >> ${shEscape(logPath)}`;
		await (serverId ? execAsyncRemote(serverId, command) : execAsync(command))
			.then(() => undefined)
			.catch(() => undefined);
	};

	let registries: Registry[];
	try {
		registries = await db.query.registry.findMany({
			where: eq(registry.organizationId, organizationId),
		});
	} catch (error) {
		await writeLog(
			`⚠️ Could not read the saved registries for the registry login: ${errorText(error)}`,
		);
		return;
	}
	registries.sort((a, b) => a.createdAt.localeCompare(b.createdAt));

	const byHost = new Map<string, Registry[]>();
	for (const entry of registries) {
		const key = registryLoginHostKey(entry.registryUrl);
		byHost.set(key, [...(byHost.get(key) ?? []), entry]);
	}

	for (const entry of registries) {
		const shared = byHost.get(registryLoginHostKey(entry.registryUrl)) ?? [];
		if (shared.length > 1) {
			if (shared[0] === entry) {
				await writeLog(
					`ℹ️ Skipped the registry login for ${entry.registryUrl || "Docker Hub"}: ${shared.length} saved registries (${shared.map((r) => r.registryName).join(", ")}) use it, so the host keeps its current login there.`,
				);
			}
			continue;
		}
		try {
			const outcome = await withHostLoginLock(serverId ?? "local", () =>
				withDeadline(
					(async () => {
						let ecrAuthPassword: string | undefined;
						if (entry.registryType === "awsEcr") {
							const token = await getECRAuthToken({
								awsAccessKeyId: entry.awsAccessKeyId || "",
								awsSecretAccessKey: entry.awsSecretAccessKey || "",
								awsRegion: entry.awsRegion || "",
							});
							ecrAuthPassword = token.password;
						}
						await runDockerLogin(
							{
								registryType: entry.registryType,
								registryUrl: entry.registryUrl,
								username: entry.username,
								password: entry.password,
								ecrAuthPassword,
							},
							serverId,
							{ timeoutSeconds: ORGANIZATION_REGISTRY_LOGIN_TIMEOUT_MS / 1000 },
						);
					})(),
					ORGANIZATION_REGISTRY_LOGIN_BACKSTOP_MS,
					loginTimeoutError,
				),
			);
			if (outcome === "busy") {
				await writeLog(
					`ℹ️ Skipped the registry login for ${entry.registryName}: another registry login on this host did not finish within ${ORGANIZATION_REGISTRY_LOGIN_WAIT_MS / 1000} s.`,
				);
			}
		} catch (error) {
			const reason = [entry.password, entry.awsSecretAccessKey].reduce<string>(
				(text, secret) => (secret ? text.split(secret).join("***") : text),
				errorText(error),
			);
			await writeLog(
				`⚠️ Could not log in to registry ${entry.registryName}: ${reason}`,
			);
		}
	}
};

function sanitizeRegistryError(
	error: unknown,
	password: string | null | undefined,
): string {
	const base =
		error instanceof Error ? error.message : "Error with registry login";
	const stderr = error instanceof ExecError ? error.stderr?.trim() : "";
	const message = stderr ? `${base}. Stderr: ${stderr}` : base;
	if (!password) return message;
	return message.split(password).join("***");
}

export const createRegistry = async (
	input: z.infer<typeof apiCreateRegistry>,
	organizationId: string,
) => {
	return await db.transaction(async (tx) => {
		const newRegistry = await tx
			.insert(registry)
			.values({
				...input,
				username: input.username ?? "",
				password: input.password ?? "",
				organizationId: organizationId,
			})
			.returning()
			.then((value) => value[0]);

		if (!newRegistry) {
			throw new TRPCError({
				code: "BAD_REQUEST",
				message: "Error input:  Inserting registry",
			});
		}

		if (IS_CLOUD && !input.serverId && input.serverId !== "none") {
			throw new TRPCError({
				code: "NOT_FOUND",
				message: "Select a server to add the registry",
			});
		}
		let ecrAuthPassword: string | undefined;
		if (newRegistry.registryType === "awsEcr") {
			const token = await getECRAuthToken({
				awsAccessKeyId: input.awsAccessKeyId || "",
				awsSecretAccessKey: input.awsSecretAccessKey || "",
				awsRegion: input.awsRegion || "",
			});
			ecrAuthPassword = token.password;
		}
		const login: RegistryLoginData = {
			registryType: newRegistry.registryType,
			registryUrl: input.registryUrl,
			username: input.username,
			password: input.password,
			ecrAuthPassword,
		};
		try {
			if (input.serverId && input.serverId !== "none") {
				await runDockerLogin(login, input.serverId);
			} else if (
				newRegistry.registryType === "cloud" ||
				newRegistry.registryType === "awsEcr"
			) {
				await runDockerLogin(login);
			}
		} catch (error) {
			const sanitized = sanitizeRegistryError(error, input.password);
			throw new TRPCError({ code: "BAD_REQUEST", message: sanitized });
		}

		return newRegistry;
	});
};

/**
 * The command that deletes one registry's own docker config dir, or null when
 * the computed path is not exactly `<base>/docker-config/<registryId>`: an odd
 * id must never turn into an `rm -rf` of the parent directory.
 */
export const getRegistryConfigDirRemovalCommand = (
	registryId: string,
	isRemote: boolean,
): string | null => {
	let dir: string;
	try {
		dir = getRegistryConfigDir(registryId, isRemote);
	} catch {
		return null;
	}
	if (
		!registryId ||
		!dir.startsWith("/") ||
		!dir.endsWith(`/docker-config/${registryId}`)
	) {
		return null;
	}
	return `rm -rf -- ${shEscape(dir)}`;
};

const errorText = (error: unknown) =>
	error instanceof Error ? error.message : String(error);

/**
 * Deletes the per-registry docker config dir (it holds that registry's login)
 * from this host and from every server of the organization. Best effort: a
 * host that cannot be reached is logged and skipped.
 */
const removeRegistryConfigDirs = async (
	registryId: string,
	organizationId: string,
) => {
	const local = getRegistryConfigDirRemovalCommand(registryId, false);
	const remote = getRegistryConfigDirRemovalCommand(registryId, true);
	if (!local || !remote) {
		console.error(`Skipping docker config cleanup for registry ${registryId}`);
		return;
	}

	const tasks: Promise<unknown>[] = [];
	if (!IS_CLOUD) {
		tasks.push(
			execAsync(local).catch((error) => {
				console.error(
					`Failed to remove the docker config dir of registry ${registryId}:`,
					errorText(error),
				);
			}),
		);
	}
	try {
		const servers = await db.query.server.findMany({
			where: eq(server.organizationId, organizationId),
			columns: { serverId: true },
		});
		for (const { serverId } of servers) {
			tasks.push(
				execAsyncRemote(serverId, remote).catch((error) => {
					console.error(
						`Failed to remove the docker config dir of registry ${registryId} on server ${serverId}:`,
						errorText(error),
					);
				}),
			);
		}
	} catch (error) {
		console.error(
			`Failed to list servers for the docker config cleanup of registry ${registryId}:`,
			errorText(error),
		);
	}
	await Promise.all(tasks);
};

export const removeRegistry = async (registryId: string) => {
	let response: Registry;
	try {
		const deleted = await db
			.delete(registry)
			.where(eq(registry.registryId, registryId))
			.returning()
			.then((res) => res[0]);

		if (!deleted) {
			throw new TRPCError({
				code: "NOT_FOUND",
				message: "Registry not found",
			});
		}
		response = deleted;
	} catch (error) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Error removing this registry",
			cause: error,
		});
	}

	// The row is gone: nothing below may turn that into a failure.
	if (!IS_CLOUD) {
		try {
			// The default config still feeds swarm --with-registry-auth.
			await execAsync(`docker logout ${shEscape(response.registryUrl)}`);
		} catch (error) {
			console.error(
				`Failed to log out of ${response.registryUrl}:`,
				errorText(error),
			);
		}
	}
	await removeRegistryConfigDirs(response.registryId, response.organizationId);

	return response;
};

export const updateRegistry = async (
	registryId: string,
	registryData: Partial<Registry> & { serverId?: string | null },
) => {
	try {
		const response = await db
			.update(registry)
			.set({
				...registryData,
			})
			.where(eq(registry.registryId, registryId))
			.returning()
			.then((res) => res[0]);

		let ecrAuthPassword: string | undefined;
		if (response?.registryType === "awsEcr") {
			const token = await getECRAuthToken({
				awsAccessKeyId: response.awsAccessKeyId || "",
				awsSecretAccessKey: response.awsSecretAccessKey || "",
				awsRegion: response.awsRegion || "",
			});
			ecrAuthPassword = token.password;
		}
		const login: RegistryLoginData = {
			registryType: response?.registryType || "cloud",
			registryUrl: response?.registryUrl || undefined,
			username: response?.username || undefined,
			password: response?.password || undefined,
			ecrAuthPassword,
		};

		if (
			IS_CLOUD &&
			!registryData?.serverId &&
			registryData?.serverId !== "none"
		) {
			throw new TRPCError({
				code: "NOT_FOUND",
				message: "Select a server to add the registry",
			});
		}

		try {
			if (registryData?.serverId && registryData?.serverId !== "none") {
				await runDockerLogin(login, registryData.serverId);
			} else if (
				response?.registryType === "cloud" ||
				response?.registryType === "awsEcr"
			) {
				await runDockerLogin(login);
			}
		} catch (execError) {
			throw new Error(sanitizeRegistryError(execError, response?.password));
		}

		return response;
	} catch (error) {
		const message =
			error instanceof TRPCError
				? error.message
				: error instanceof Error
					? error.message
					: "Error updating this registry";
		throw new TRPCError({
			code: "BAD_REQUEST",
			message,
		});
	}
};

/**
 * Finds a registry by ID, intentionally excluding secrets (password, awsSecretAccessKey).
 * Used for API responses and authorization checks where secrets are not needed.
 * Code that needs secrets (login, deploy) should query the DB directly or
 * use application relations which include all fields.
 */
export const findRegistryById = async (registryId: string) => {
	const registryResponse = await db.query.registry.findFirst({
		where: eq(registry.registryId, registryId),
		columns: {
			password: false,
			awsSecretAccessKey: false,
		},
	});
	if (!registryResponse) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "Registry not found",
		});
	}
	return registryResponse;
};

export const findRegistryByIdWithCredentials = async (registryId: string) => {
	const registryResponse = await db.query.registry.findFirst({
		where: eq(registry.registryId, registryId),
	});
	if (!registryResponse) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "Registry not found",
		});
	}
	return registryResponse;
};

export const findAllRegistryByOrganizationId = async (
	organizationId: string,
) => {
	const registryResponse = await db.query.registry.findMany({
		where: eq(registry.organizationId, organizationId),
		columns: {
			password: false,
			awsSecretAccessKey: false,
		},
	});
	return registryResponse;
};
