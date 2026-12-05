import {
	type DeployGuardrails,
	deployGuardrailsSchema,
} from "@dokploy/server/db/validations/compose-guardrails";
import {
	type ComposeRollingReplace,
	composeRollingReplaceSchema,
} from "@dokploy/server/db/validations/compose-rolling";
import { deployPriorityInput } from "@dokploy/server/db/validations/deploy-priority";
import { domainCertResolver } from "@dokploy/server/db/validations/domain";
import { composePathSchema } from "@dokploy/server/utils/compose-path";
import { VALID_BRANCH_REGEX } from "@dokploy/server/utils/git-branch-validation";
import {
	isValidPreviewWildcard,
	PREVIEW_WILDCARD_GUIDANCE,
} from "@dokploy/server/utils/preview-wildcard";
import { watchPathsSchema } from "@dokploy/server/utils/watch-paths/validate-watch-paths";
import { relations } from "drizzle-orm";
import {
	boolean,
	integer,
	jsonb,
	pgEnum,
	pgTable,
	text,
} from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { nanoid } from "nanoid";
import { z } from "zod";
import { backups } from "./backups";
import { bitbucket } from "./bitbucket";
import {
	apiBuildOriginInput,
	apiLiveBuildInput,
	deployments,
} from "./deployment";
import { domains } from "./domain";
import { environments } from "./environment";
import { gitea } from "./gitea";
import { github } from "./github";
import { gitlab } from "./gitlab";
import { mounts } from "./mount";
import { patch } from "./patch";
import { previewDeployments } from "./preview-deployments";
import { registry } from "./registry";
import { schedules } from "./schedule";
import { server } from "./server";
import {
	applicationStatus,
	certificateType,
	includeEnvInput,
	triggerType,
} from "./shared";
import { sshKeys } from "./ssh-key";
import {
	APP_NAME_MESSAGE,
	APP_NAME_REGEX,
	encryptedText,
	generateAppName,
} from "./utils";
export const sourceTypeCompose = pgEnum("sourceTypeCompose", [
	"git",
	"github",
	"gitlab",
	"bitbucket",
	"gitea",
	"raw",
	// A stack that follows GitHub Actions releases (T-13879): its file stays stored in Dokploy.
	"github-actions",
]);

export const composeType = pgEnum("composeType", ["docker-compose", "stack"]);

export const compose = pgTable("compose", {
	composeId: text("composeId")
		.notNull()
		.primaryKey()
		.$defaultFn(() => nanoid()),
	name: text("name").notNull(),
	appName: text("appName")
		.notNull()
		.$defaultFn(() => generateAppName("compose")),
	description: text("description"),
	env: encryptedText("env"),
	composeFile: text("composeFile").notNull().default(""),
	refreshToken: text("refreshToken").$defaultFn(() => nanoid()),
	sourceType: sourceTypeCompose("sourceType").notNull().default("github"),
	composeType: composeType("composeType").notNull().default("docker-compose"),
	// Github
	repository: text("repository"),
	owner: text("owner"),
	branch: text("branch"),
	autoDeploy: boolean("autoDeploy").$defaultFn(() => true),
	// Redeploy when a ${{vault.*}} value it uses changes (docs/vault-redeploy-on-change.md).
	vaultRedeployOnChange: boolean("vaultRedeployOnChange")
		.notNull()
		.default(false),
	// Gitlab
	gitlabProjectId: integer("gitlabProjectId"),
	gitlabRepository: text("gitlabRepository"),
	gitlabOwner: text("gitlabOwner"),
	gitlabBranch: text("gitlabBranch"),
	gitlabPathNamespace: text("gitlabPathNamespace"),
	// Bitbucket
	bitbucketRepository: text("bitbucketRepository"),
	bitbucketRepositorySlug: text("bitbucketRepositorySlug"),
	bitbucketOwner: text("bitbucketOwner"),
	bitbucketBranch: text("bitbucketBranch"),
	// Gitea
	giteaRepository: text("giteaRepository"),
	giteaOwner: text("giteaOwner"),
	giteaBranch: text("giteaBranch"),
	// Git
	customGitUrl: text("customGitUrl"),
	customGitBranch: text("customGitBranch"),
	customGitSSHKeyId: text("customGitSSHKeyId").references(
		() => sshKeys.sshKeyId,
		{
			onDelete: "set null",
		},
	),
	command: text("command").notNull().default(""),
	//
	createEnvFile: boolean("createEnvFile").notNull().default(true),
	enableSubmodules: boolean("enableSubmodules").notNull().default(false),
	composePath: text("composePath").notNull().default("./docker-compose.yml"),
	suffix: text("suffix").notNull().default(""),
	randomize: boolean("randomize").notNull().default(false),
	isolatedDeployment: boolean("isolatedDeployment").notNull().default(false),
	isolatedNetworkMtu: integer("isolatedNetworkMtu"),
	// Keep this for backward compatibility since we will not add the prefix anymore to volumes
	isolatedDeploymentsVolume: boolean("isolatedDeploymentsVolume")
		.notNull()
		.default(false),
	// --- Preview deployments (per-PR isolated stack copies) ---
	// Names mirror the equivalent application.ts fields. Compose previews derive
	// per-service domains from the compose's existing domains, so there is no
	// previewPort / previewBuildArgs / previewBuildSecrets here.
	previewEnv: encryptedText("previewEnv"),
	previewLabels: text("previewLabels").array(),
	previewWildcard: text("previewWildcard"),
	previewLimit: integer("previewLimit").default(3),
	previewHttps: boolean("previewHttps").notNull().default(false),
	previewPath: text("previewPath").default("/"),
	previewCertificateType: certificateType("previewCertificateType")
		.notNull()
		.default("none"),
	previewCustomCertResolver: text("previewCustomCertResolver"),
	isPreviewDeploymentsActive: boolean("isPreviewDeploymentsActive")
		.notNull()
		.default(false),
	previewRequireCollaboratorPermissions: boolean(
		"previewRequireCollaboratorPermissions",
	)
		.notNull()
		.default(true),
	/**
	 * Fork column (Snapvisor integration). Name of the Snapvisor project that
	 * receives this compose service's preview-deployment builds; `null` means
	 * visual testing is off. See services/snapvisor.ts.
	 */
	snapvisorProjectName: text("snapvisorProjectName"),
	pullImages: boolean("pullImages").notNull().default(false),
	/**
	 * Deprecated, replaced by `pullImages` (upstream v0.31.0). Kept in the schema and
	 * mirrored on write by `updateCompose` so a rollback to v0.30.8-community.51, which
	 * still selects this column, keeps working and the next drizzle generate does not
	 * emit a DROP. Drop it in a later release once DOKPLOY_MIN_PINNED_VERSION has moved
	 * past c51. Never read it for behavior and never expose it as API input.
	 */
	pullImagesOnDeploy: boolean("pullImagesOnDeploy").notNull().default(false),
	triggerType: triggerType("triggerType").default("push"),
	composeStatus: applicationStatus("composeStatus").notNull().default("idle"),
	icon: text("icon"),
	environmentId: text("environmentId")
		.notNull()
		.references(() => environments.environmentId, { onDelete: "cascade" }),
	createdAt: text("createdAt")
		.notNull()
		.$defaultFn(() => new Date().toISOString()),
	watchPaths: text("watchPaths").array(),
	/**
	 * Fork column (build-policy). GitHub check-run names that must conclude
	 * successfully on the deployed commit before the deploy step runs. Empty
	 * (the default) means ungated. See services/build-policy/README.md.
	 */
	requiredChecks: text("requiredChecks").array(),
	githubId: text("githubId").references(() => github.githubId, {
		onDelete: "set null",
	}),
	gitlabId: text("gitlabId").references(() => gitlab.gitlabId, {
		onDelete: "set null",
	}),
	bitbucketId: text("bitbucketId").references(() => bitbucket.bitbucketId, {
		onDelete: "set null",
	}),
	giteaId: text("giteaId").references(() => gitea.giteaId, {
		onDelete: "set null",
	}),
	serverId: text("serverId").references(() => server.serverId, {
		onDelete: "cascade",
	}),
	/**
	 * Fork columns (compose build server). When both are set, `docker compose
	 * build` runs on `buildServerId`, the built images are pushed to
	 * `buildRegistryId`, and the serving host only pulls and runs them. Always
	 * set together (enforced by `assertComposeBuildSettings`).
	 */
	buildServerId: text("buildServerId").references(() => server.serverId, {
		onDelete: "set null",
	}),
	buildRegistryId: text("buildRegistryId").references(
		() => registry.registryId,
		{
			onDelete: "set null",
		},
	),
	serviceNetworks: jsonb("serviceNetworks")
		.$type<
			Array<{
				serviceName: string;
				networkIds: string[];
				detachDokployNetwork: boolean;
			}>
		>()
		.default([]),
	/**
	 * Fork column: opt-in deploy guardrails (phase timestamps, docker events
	 * capture, pre-done health check). `null` = everything off, which is every
	 * existing row. See utils/builders/compose-guardrails.ts.
	 */
	deployGuardrails: jsonb("deployGuardrails").$type<DeployGuardrails>(),
	/**
	 * Fork column: opt-in rolling replace of selected services (scale up, wait
	 * healthy, remove the old container). `null` = off, which is every existing
	 * row. Separate from `deployGuardrails` on purpose: this one acts on the
	 * deploy, the guardrails only observe. See utils/builders/compose-rolling.ts.
	 */
	rollingReplace: jsonb("rollingReplace").$type<ComposeRollingReplace>(),
});

export const composeRelations = relations(compose, ({ one, many }) => ({
	environment: one(environments, {
		fields: [compose.environmentId],
		references: [environments.environmentId],
	}),
	deployments: many(deployments),
	mounts: many(mounts),
	customGitSSHKey: one(sshKeys, {
		fields: [compose.customGitSSHKeyId],
		references: [sshKeys.sshKeyId],
	}),
	domains: many(domains),
	github: one(github, {
		fields: [compose.githubId],
		references: [github.githubId],
	}),
	gitlab: one(gitlab, {
		fields: [compose.gitlabId],
		references: [gitlab.gitlabId],
	}),
	bitbucket: one(bitbucket, {
		fields: [compose.bitbucketId],
		references: [bitbucket.bitbucketId],
	}),
	gitea: one(gitea, {
		fields: [compose.giteaId],
		references: [gitea.giteaId],
	}),
	server: one(server, {
		fields: [compose.serverId],
		references: [server.serverId],
		relationName: "composeServer",
	}),
	buildServer: one(server, {
		fields: [compose.buildServerId],
		references: [server.serverId],
		relationName: "composeBuildServer",
	}),
	buildRegistry: one(registry, {
		fields: [compose.buildRegistryId],
		references: [registry.registryId],
		relationName: "composeBuildRegistry",
	}),
	backups: many(backups),
	schedules: many(schedules),
	patches: many(patch),
	previewDeployments: many(previewDeployments),
}));

const branchField = z
	.string()
	.min(1)
	.regex(VALID_BRANCH_REGEX, "Invalid branch name")
	.nullable()
	.optional();

const createSchema = createInsertSchema(compose, {
	name: z.string().min(1),
	branch: branchField,
	gitlabBranch: branchField,
	bitbucketBranch: branchField,
	giteaBranch: branchField,
	customGitBranch: branchField,
	appName: z
		.string()
		.min(1)
		.max(63)
		.regex(APP_NAME_REGEX, APP_NAME_MESSAGE)
		.optional(),
	description: z.string(),
	env: z.string().optional(),
	composeFile: z.string().optional(),
	environmentId: z.string(),
	customGitSSHKeyId: z.string().optional(),
	buildServerId: z.string().nullable().optional(),
	buildRegistryId: z.string().nullable().optional(),
	command: z.string().optional(),
	createEnvFile: z.boolean().optional(),
	// See utils/compose-path (T-8238).
	composePath: composePathSchema,
	composeType: z.enum(["docker-compose", "stack"]).optional(),
	// Refuses extglob/brace/paren patterns (picomatch ReDoS GHSA-fc5q-39xc-vjpf).
	watchPaths: watchPathsSchema.optional(),
	// build-policy hook: array column, needs the same explicit zod shape.
	requiredChecks: z.array(z.string()).optional(),
	sourceType: z
		.enum([
			"git",
			"github",
			"gitlab",
			"bitbucket",
			"gitea",
			"raw",
			"github-actions",
		])
		.optional(),
	triggerType: z.enum(["push", "tag"]).optional(),
	composeStatus: z.enum(["idle", "running", "done", "error"]).optional(),
	previewEnv: z.string().optional(),
	previewLabels: z.array(z.string()).optional(),
	previewWildcard: z
		.string()
		.refine(isValidPreviewWildcard, { message: PREVIEW_WILDCARD_GUIDANCE })
		.optional(),
	previewCertificateType: z.enum(["letsencrypt", "none", "custom"]).optional(),
	previewCustomCertResolver: domainCertResolver.optional(),
	icon: z
		.string()
		.max(2 * 1024 * 1024, "Icon must be less than 2MB")
		.nullable()
		.optional(),
	serviceNetworks: z
		.array(
			z.object({
				serviceName: z.string(),
				networkIds: z.array(z.string()),
				detachDokployNetwork: z.boolean(),
			}),
		)
		.optional(),
	deployGuardrails: deployGuardrailsSchema.nullable().optional(),
	rollingReplace: composeRollingReplaceSchema.nullable().optional(),
});

export const apiCreateCompose = createSchema
	.pick({
		name: true,
		description: true,
		environmentId: true,
		composeType: true,
		appName: true,
		serverId: true,
		composeFile: true,
		sourceType: true,
	})
	.extend({
		// Only Connect makes a stack follow GitHub Actions (T-13879).
		sourceType: z
			.enum(["git", "github", "gitlab", "bitbucket", "gitea", "raw"])
			.optional(),
	});

export const apiCreateComposeByTemplate = createSchema
	.pick({
		environmentId: true,
	})
	.extend({
		id: z.string().min(1),
		serverId: z.string().optional(),
	});

export const apiFindCompose = z.object({
	composeId: z.string().min(1),
});

export const apiReadCompose = apiFindCompose.extend({
	includeEnv: includeEnvInput,
});

export const apiDeployCompose = z.object({
	composeId: z.string().min(1),
	title: z.string().optional(),
	description: z.string().optional(),
	freshVolumes: z.boolean().optional(),
	priority: deployPriorityInput,
	...apiBuildOriginInput,
	...apiLiveBuildInput,
});

export const apiRedeployCompose = z.object({
	composeId: z.string().min(1),
	title: z.string().optional(),
	description: z.string().optional(),
	freshVolumes: z.boolean().optional(),
	priority: deployPriorityInput,
	...apiBuildOriginInput,
	...apiLiveBuildInput,
});

export const apiDeleteCompose = z.object({
	composeId: z.string().min(1),
	deleteVolumes: z.boolean().default(false),
});

export const apiFetchServices = z.object({
	composeId: z.string().min(1),
	type: z.enum(["fetch", "cache"]).optional().default("cache"),
});

export const apiUpdateCompose = createSchema
	.partial()
	.extend({
		composeId: z.string(),
		composeFile: z.string().optional(),
		command: z.string().optional(),
	})
	// `snapvisorProjectName` only goes through `snapvisor.setComposeProject`,
	// which validates the slug and checks the organization.
	// `composeStatus` is written by deploys only: a compose with a done
	// deployment claims the volume names its file declares (T-6822).
	.omit({
		serverId: true,
		environmentId: true,
		appName: true,
		snapvisorProjectName: true,
		composeStatus: true,
		// Deprecated mirror of `pullImages`, written by updateCompose only.
		pullImagesOnDeploy: true,
	});

export const apiSaveEnvironmentVariablesCompose = createSchema
	.pick({
		composeId: true,
		env: true,
	})
	.required()
	.extend({
		createEnvFile: z.boolean().optional(),
	});

export const apiRandomizeCompose = createSchema
	.pick({
		composeId: true,
	})
	.extend({
		suffix: z.string().optional(),
		composeId: z.string().min(1),
	});
