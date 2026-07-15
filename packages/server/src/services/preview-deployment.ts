import { db } from "@dokploy/server/db";
import {
	type apiCreatePreviewDeployment,
	deployments,
	organization,
	previewDeployments,
} from "@dokploy/server/db/schema";
import { TRPCError } from "@trpc/server";
import { and, desc, eq } from "drizzle-orm";
import type { z } from "zod";
import { generatePassword } from "../templates";
import { removeService } from "../utils/docker/utils";
import { removeDirectoryCode } from "../utils/filesystem/directory";
import { authGithub } from "../utils/providers/github";
import { removeTraefikConfig } from "../utils/traefik/application";
import { manageDomain } from "../utils/traefik/domain";
import { findApplicationById } from "./application";
import { removeDeploymentsByPreviewDeploymentId } from "./deployment";
import { createDomain } from "./domain";
import { getRemotePublicIp, isPrivateIp } from "../utils/ip";
import { getPublicIpWithFallback } from "../wss/utils";
import { type Github, getIssueComment } from "./github";
import { getWebServerSettings } from "./web-server-settings";

export type PreviewDeployment = typeof previewDeployments.$inferSelect;

export const findPreviewDeploymentById = async (
	previewDeploymentId: string,
) => {
	const application = await db.query.previewDeployments.findFirst({
		where: eq(previewDeployments.previewDeploymentId, previewDeploymentId),
		with: {
			domain: true,
			application: {
				columns: {
					applicationId: true,
					serverId: true,
					buildServerId: true,
				},
			},
		},
	});
	if (!application) {
		throw new TRPCError({
			code: "NOT_FOUND",
			message: "Preview Deployment not found",
		});
	}
	return application;
};

export const removePreviewDeployment = async (previewDeploymentId: string) => {
	try {
		const previewDeployment =
			await findPreviewDeploymentById(previewDeploymentId);
		const application = await findApplicationById(
			previewDeployment.applicationId,
		);

		application.appName = previewDeployment.appName;
		const cleanupOperations = [
			async () =>
				await removeService(application?.appName, application?.serverId),
			async () =>
				await removeDeploymentsByPreviewDeploymentId(
					previewDeployment,
					application?.serverId,
				),
			async () =>
				await removeDirectoryCode(application?.appName, application?.serverId),
			async () =>
				await removeTraefikConfig(application?.appName, application?.serverId),
			async () =>
				await db
					.delete(previewDeployments)
					.where(
						eq(previewDeployments.previewDeploymentId, previewDeploymentId),
					)
					.returning(),
		];
		for (const operation of cleanupOperations) {
			try {
				await operation();
			} catch (error) {
				console.error(error);
			}
		}
		return previewDeployment;
	} catch (error) {
		const message =
			error instanceof Error
				? error.message
				: "Error deleting this preview deployment";
		throw new TRPCError({
			code: "BAD_REQUEST",
			message,
		});
	}
};
// testing-tesoitnmg-ddq0ul-preview-ihl44o
export const updatePreviewDeployment = async (
	previewDeploymentId: string,
	previewDeploymentData: Partial<PreviewDeployment>,
) => {
	const application = await db
		.update(previewDeployments)
		.set({
			...previewDeploymentData,
		})
		.where(eq(previewDeployments.previewDeploymentId, previewDeploymentId))
		.returning();

	return application;
};

export const findPreviewDeploymentsByApplicationId = async (
	applicationId: string,
) => {
	const deploymentsList = await db.query.previewDeployments.findMany({
		where: eq(previewDeployments.applicationId, applicationId),
		orderBy: desc(previewDeployments.createdAt),
		with: {
			deployments: {
				orderBy: desc(deployments.createdAt),
			},
			domain: true,
		},
	});
	return deploymentsList;
};

const isUniqueViolation = (error: unknown): boolean => {
	if (!error || typeof error !== "object") return false;
	const code = (error as { code?: unknown }).code;
	const cause = (error as { cause?: unknown }).cause;
	if (code === "23505") return true;
	if (
		cause &&
		typeof cause === "object" &&
		(cause as { code?: unknown }).code === "23505"
	) {
		return true;
	}
	return false;
const slugify = (value: string): string => {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9-]/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "")
		.slice(0, 63);
};

export const interpolateSubdomainTemplate = (
	template: string,
	vars: {
		appName: string;
		prNumber: string;
		branchName: string;
		uniqueId: string;
	},
): string => {
	return template
		.replace(/\$\{appName\}/g, vars.appName)
		.replace(/\$\{prNumber\}/g, vars.prNumber)
		.replace(/\$\{branchName\}/g, slugify(vars.branchName))
		.replace(/\$\{uniqueId\}/g, vars.uniqueId);
};

export const createPreviewDeployment = async (
	schema: z.infer<typeof apiCreatePreviewDeployment>,
) => {
	const application = await findApplicationById(schema.applicationId);
	const uniqueId = generatePassword(6);
	const domainTemplate = application.previewWildcard || "*.sslip.io";

	const hasIdentifier =
		domainTemplate.includes("${prNumber}") ||
		domainTemplate.includes("${branchName}") ||
		domainTemplate.includes("${uniqueId}");

	const appName: string = `preview-${application.appName}-${uniqueId}`;
	let generateDomain: string;

	if (hasIdentifier) {
		const interpolated = interpolateSubdomainTemplate(domainTemplate, {
			appName: application.appName,
			prNumber: schema.pullRequestNumber,
			branchName: schema.branch,
			uniqueId,
		});
		generateDomain = interpolated.replace("*", application.appName);
	} else {
		const org = await db.query.organization.findFirst({
			where: eq(
				organization.id,
				application.environment.project.organizationId,
			),
		});
		generateDomain = await generateWildcardDomain(
			domainTemplate,
			appName,
			application.server?.ipAddress || "",
			org?.ownerId || "",
		);
	}

	// Insert the row first (with an empty comment-id placeholder) so the unique
	// index on (applicationId, pullRequestId) is the single source of truth for
	// dedup. This closes the race where two concurrent webhooks (e.g.
	// pull_request.opened and pull_request.labeled for a PR opened with a label
	// pre-attached) both pass the "does a preview exist?" check and each insert a
	// new row. The insert loser reuses the winner's row instead of duplicating.
	let previewDeployment: typeof previewDeployments.$inferSelect | undefined;
	try {
		previewDeployment = await db
			.insert(previewDeployments)
			.values({
				...schema,
				appName: appName,
				pullRequestCommentId: "",
			})
			.returning()
			.then((value) => value[0]);
	} catch (error) {
		if (isUniqueViolation(error)) {
			const existing = await findPreviewDeploymentByApplicationId(
				schema.applicationId,
				schema.pullRequestId,
			);
			if (existing) {
				console.log(
					`Preview deployment already exists for application=${schema.applicationId} pr=${schema.pullRequestId}; reusing ${existing.previewDeploymentId}`,
				);
				return existing;
			}
			console.error(
				"Preview deployment unique-violation without an existing row — this should not happen",
				error,
			);
		}
		throw error;
	}
	// The initializing comment is GitHub-specific (posted via the GitHub App).
	// GitLab previews (application.sourceType === "gitlab") have no GitHub
	// provider, so authGithub would throw; they surface status via MR notes
	// posted from the GitLab webhook handler instead.
	let pullRequestCommentId = "";
	if (application.sourceType === "github") {
		const octokit = authGithub(application?.github as Github);

		const runningComment = getIssueComment(
			application.name,
			"initializing",
			`${application.previewHttps ? "https" : "http"}://${generateDomain}`,
		);

		const issue = await octokit.rest.issues.createComment({
			owner: application?.owner || "",
			repo: application?.repository || "",
			issue_number: Number.parseInt(schema.pullRequestNumber),
			body: `### Dokploy Preview Deployment\n\n${runningComment}`,
		});
		pullRequestCommentId = `${issue.data.id}`;
	}
	const org = await db.query.organization.findFirst({
		where: eq(organization.id, application.environment.project.organizationId),
	});
	const generateDomain = await generatePreviewWildcardDomain(
		application.previewWildcard || "*.sslip.io",
		appName,
		application.server?.ipAddress || "",
		org?.ownerId || "",
		application.server?.serverId,
		schema.pullRequestNumber,
	);

	const octokit = authGithub(application?.github as Github);

	const runningComment = getIssueComment(
		application.name,
		"initializing",
		`${application.previewHttps ? "https" : "http"}://${generateDomain}`,
	);

	const issue = await octokit.rest.issues.createComment({
		owner: application?.owner || "",
		repo: application?.repository || "",
		issue_number: Number.parseInt(schema.pullRequestNumber),
		body: `### Dokploy Preview Deployment\n\n${runningComment}`,
	});

	const previewDeployment = await db
		.insert(previewDeployments)
		.values({
			...schema,
			appName: appName,
			pullRequestCommentId,
		})
		.returning()
		.then((value) => value[0]);

	if (!previewDeployment) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "Error creating the preview deployment",
		});
	}

	// Post the initial PR comment now that we hold the unique row. A comment
	// failure must not roll back the row — the deploy flow recreates a missing
	// comment on the first deploy attempt.
	try {
		const octokit = authGithub(application?.github as Github);
		const runningComment = getIssueComment(
			application.name,
			"initializing",
			`${application.previewHttps ? "https" : "http"}://${generateDomain}`,
		);
		const issue = await octokit.rest.issues.createComment({
			owner: application?.owner || "",
			repo: application?.repository || "",
			issue_number: Number.parseInt(schema.pullRequestNumber),
			body: `### Dokploy Preview Deployment\n\n${runningComment}`,
		});
		await db
			.update(previewDeployments)
			.set({ pullRequestCommentId: `${issue.data.id}` })
			.where(
				eq(
					previewDeployments.previewDeploymentId,
					previewDeployment.previewDeploymentId,
				),
			);
		previewDeployment.pullRequestCommentId = `${issue.data.id}`;
	} catch (error) {
		console.error(
			`Failed to create preview deployment PR comment for application=${schema.applicationId} pr=${schema.pullRequestId}:`,
			error,
		);
	}

	const newDomain = await createDomain({
		host: generateDomain,
		path: application.previewPath,
		port: application.previewPort,
		https: application.previewHttps,
		certificateType: application.previewCertificateType,
		customCertResolver: application.previewCustomCertResolver,
		domainType: "preview",
		previewDeploymentId: previewDeployment.previewDeploymentId,
	});

	application.appName = appName;

	await manageDomain(application, newDomain);

	await db
		.update(previewDeployments)
		.set({
			domainId: newDomain.domainId,
		})
		.where(
			eq(
				previewDeployments.previewDeploymentId,
				previewDeployment.previewDeploymentId,
			),
		);

	return previewDeployment;
};

export const findPreviewDeploymentsByPullRequestId = async (
	pullRequestId: string,
) => {
	const previewDeploymentResult = await db.query.previewDeployments.findMany({
		where: eq(previewDeployments.pullRequestId, pullRequestId),
	});

	return previewDeploymentResult;
};

export const findPreviewDeploymentByApplicationId = async (
	applicationId: string,
	pullRequestId: string,
) => {
	const previewDeploymentResult = await db.query.previewDeployments.findFirst({
		where: and(
			eq(previewDeployments.applicationId, applicationId),
			eq(previewDeployments.pullRequestId, pullRequestId),
		),
	});

	return previewDeploymentResult;
};

export const generatePreviewWildcardDomain = async (
	baseDomain: string,
	appName: string,
	serverIp: string,
	_userId: string,
	serverId?: string,
	pullRequestNumber: string,
): Promise<string> => {
	if (!baseDomain.includes("*") && !baseDomain.includes("${prNumber}")) {
		throw new Error(
			'The domain must include "*" or the "${prNumber}" variable, otherwise every pull request would collide on the same domain.',
		);
	}

	const domain = baseDomain.replaceAll("${prNumber}", pullRequestNumber);

	if (!domain.includes("*")) {
		return domain;
	}

	if (!domain.startsWith("*.")) {
		throw new Error(
			'The base domain must start with "*." or use the "${prNumber}" variable without a wildcard.',
		);
	}
	const hash = `${appName}`;
	if (domain.includes("sslip.io")) {
		let ip = "";

		if (process.env.NODE_ENV === "development") {
			ip = "127.0.0.1";
		}

		if (serverIp) {
			ip = serverIp;
		}

		if (!ip) {
			const settings = await getWebServerSettings();
			ip = settings?.serverIp || "";
		}

		if (process.env.NODE_ENV !== "development" && isPrivateIp(ip)) {
			ip = serverId
				? (await getRemotePublicIp(serverId)) ?? ip
				: (await getPublicIpWithFallback()) || ip;
		}

		const slugIp = ip.replaceAll(".", "-").replaceAll(":", "-");
		return baseDomain.replace(
		const slugIp = ip.replaceAll(".", "-");
		return domain.replace(
			"*",
			`${hash}${slugIp === "" ? "" : `-${slugIp}`}`,
		);
	}

	return domain.replace("*", hash);
};
