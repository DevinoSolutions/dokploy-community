import {
	RESYNC_DEFAULT_ENGINE_URL,
	RESYNC_ID_REGEX,
	RESYNC_TOKEN_REGEX,
	resyncEngineUrlProblem,
} from "@dokploy/server/utils/vault/resync-reference";
import { jsonb, pgEnum, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { nanoid } from "nanoid";
import { z } from "zod";
import { organization } from "./account";

export const vaultProviderType = pgEnum("VaultProviderType", [
	"hashicorp",
	"infisical",
	"aws",
	"aws-parameter-store",
	"doppler",
	"azure",
	"scaleway",
	"phase",
	"resync",
]);

export const hashicorpVaultConfigSchema = z.object({
	providerType: z.literal("hashicorp"),
	url: z.string().url(),
	token: z.string().min(1),
	namespace: z.string().optional(),
	mount: z.string().min(1).default("secret"),
});

export const infisicalVaultConfigSchema = z.object({
	providerType: z.literal("infisical"),
	siteUrl: z.string().url().default("https://app.infisical.com"),
	clientId: z.string().min(1),
	clientSecret: z.string().min(1),
	projectId: z.string().min(1),
	environmentSlug: z.string().min(1),
	secretPath: z.string().default("/"),
});

export const awsVaultConfigSchema = z.object({
	providerType: z.literal("aws"),
	region: z.string().min(1),
	accessKeyId: z.string().min(1),
	secretAccessKey: z.string().min(1),
	endpoint: z.string().url().optional(),
});

export const awsParameterStoreVaultConfigSchema = z.object({
	providerType: z.literal("aws-parameter-store"),
	region: z.string().min(1),
	accessKeyId: z.string().min(1),
	secretAccessKey: z.string().min(1),
	endpoint: z.string().url().optional(),
	parameterPath: z
		.string()
		.trim()
		.refine((path) => path === "" || path.startsWith("/"), {
			message: "Parameter discovery path must start with /",
		})
		.optional(),
});

export const dopplerVaultConfigSchema = z.object({
	providerType: z.literal("doppler"),
	serviceToken: z.string().min(1),
	project: z.string().optional(),
	config: z.string().optional(),
});

export const azureVaultConfigSchema = z.object({
	providerType: z.literal("azure"),
	vaultUri: z.string().url(),
	tenantId: z.string().min(1),
	clientId: z.string().min(1),
	clientSecret: z.string().min(1),
});

export const scalewayVaultConfigSchema = z.object({
	providerType: z.literal("scaleway"),
	region: z.string().min(1).default("fr-par"),
	projectId: z.string().min(1),
	secretKey: z.string().min(1),
	apiUrl: z.string().url().default("https://api.scaleway.com"),
});

export const phaseVaultConfigSchema = z.object({
	providerType: z.literal("phase"),
	token: z.string().min(1),
	appId: z.string().min(1),
	env: z.string().min(1),
	path: z.string().default("/"),
	apiUrl: z.string().url().default("https://api.phase.dev"),
});

const resyncIdSchema = (label: string, prefix: "o-" | "p-") =>
	z
		.string()
		.regex(
			RESYNC_ID_REGEX,
			`${label} must be 3-32 lowercase letters and digits, without the "${prefix}" prefix`,
		);

export const resyncVaultConfigSchema = z.object({
	providerType: z.literal("resync"),
	url: z
		.string()
		.superRefine((url, ctx) => {
			const problem = resyncEngineUrlProblem(url);
			if (problem) {
				ctx.addIssue({ code: "custom", message: problem });
			}
		})
		.default(RESYNC_DEFAULT_ENGINE_URL),
	organizationId: resyncIdSchema("Organization ID", "o-"),
	projectId: resyncIdSchema("Project ID", "p-"),
	// The fork stores this token encrypted ("enc:v1:..."): a value of that shape
	// typed in is refused, so a copied ciphertext can never be fed back in to
	// make this server decrypt it. The browser's "********" (keep the saved
	// token) is printable ASCII, so it passes the shape check.
	token: z
		.string()
		.min(1)
		.regex(
			RESYNC_TOKEN_REGEX,
			"The server token is letters, digits and symbols, with no space or line break",
		)
		.refine((token) => !token.startsWith("enc:"), {
			message: "Paste the server token Resync shows",
		}),
});

export const vaultProviderConfigSchema = z.discriminatedUnion("providerType", [
	hashicorpVaultConfigSchema,
	infisicalVaultConfigSchema,
	awsVaultConfigSchema,
	awsParameterStoreVaultConfigSchema,
	dopplerVaultConfigSchema,
	azureVaultConfigSchema,
	scalewayVaultConfigSchema,
	phaseVaultConfigSchema,
	resyncVaultConfigSchema,
]);

export type VaultProviderConfig = z.infer<typeof vaultProviderConfigSchema>;

export const vaultProviderAssignmentSchema = z.object({
	projectId: z.string().min(1),
	environmentIds: z.array(z.string().min(1)).default([]),
});

export type VaultProviderAssignment = z.infer<
	typeof vaultProviderAssignmentSchema
>;

export const vaultProvider = pgTable(
	"vault_provider",
	{
		vaultProviderId: text("vaultProviderId")
			.notNull()
			.primaryKey()
			.$defaultFn(() => nanoid()),
		name: text("name").notNull(),
		providerType: vaultProviderType("providerType").notNull(),
		config: jsonb("config").$type<VaultProviderConfig>().notNull(),
		assignments: jsonb("assignments")
			.$type<VaultProviderAssignment[]>()
			.notNull()
			.default([]),
		organizationId: text("organizationId")
			.notNull()
			.references(() => organization.id, { onDelete: "cascade" }),
		// When the provider's credential stops working (ISO 8601), read from the
		// provider on save and on every deploy that reads it; null when the
		// provider cannot tell. Only providers with inspectCredential set it.
		credentialExpiresAt: text("credentialExpiresAt"),
		createdAt: text("createdAt")
			.notNull()
			.$defaultFn(() => new Date().toISOString()),
	},
	(table) => [
		uniqueIndex("vault_provider_org_name_idx").on(
			table.organizationId,
			table.name,
		),
	],
);

const vaultProviderNameSchema = z
	.string()
	.min(1)
	.max(64)
	.regex(
		/^[a-zA-Z0-9_-]+$/,
		"Name can only contain letters, numbers, dashes and underscores",
	);

const createSchema = createInsertSchema(vaultProvider);

export const apiCreateVaultProvider = createSchema.pick({}).extend({
	name: vaultProviderNameSchema,
	config: vaultProviderConfigSchema,
	assignments: z.array(vaultProviderAssignmentSchema),
});

export const apiUpdateVaultProvider = createSchema.pick({}).extend({
	vaultProviderId: z.string().min(1),
	name: vaultProviderNameSchema,
	config: vaultProviderConfigSchema,
	assignments: z.array(vaultProviderAssignmentSchema),
});

export const apiFindOneVaultProvider = z.object({
	vaultProviderId: z.string().min(1),
});

export const apiRemoveVaultProvider = z.object({
	vaultProviderId: z.string().min(1),
});

export const apiTestVaultProvider = z.object({
	vaultProviderId: z.string().min(1).optional(),
	config: vaultProviderConfigSchema.optional(),
});

export const apiListVaultSecretNames = z.object({
	vaultProviderId: z.string().min(1),
	projectId: z.string().min(1),
	environmentId: z.string().optional(),
});
