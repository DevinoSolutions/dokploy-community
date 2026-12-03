import { z } from "zod";
import { getDomainHostError } from "../../utils/hostname-validation";

export const domainPath = z
	.string()
	.regex(
		/^(\/[^`\s$]*)?$/,
		"Path must start with '/' and cannot contain spaces, backticks or '$'",
	);

// customEntrypoint is interpolated into a compose label KEY
// (traefik.http.routers.<name>-<entrypoint>...), and the cert resolver and the
// middleware references into label values and Traefik file config, so they are
// plain tokens: no dots, equals signs, slashes, quotes, backticks, commas or
// whitespace that could start another label or rule.
//
// The entrypoint is the strictest: it becomes part of a label KEY. The cert
// resolver and middleware names are label VALUES / config values, so they may
// also carry '.' (Dokploy's own names look like stripprefix-<appName>-1@docker).
export const DOMAIN_TOKEN_REGEX = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
export const DOMAIN_CERT_RESOLVER_REGEX = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
export const DOMAIN_MIDDLEWARE_REF_REGEX =
	/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}(@[A-Za-z0-9_-]{1,32})?$/;

// "" stays valid for both: the forms send it when nothing is picked, and the
// renderers treat it like no value (default entrypoint, no resolver).
export const domainEntrypoint = z.union([
	z.literal(""),
	z
		.string()
		.regex(
			DOMAIN_TOKEN_REGEX,
			"Entrypoint must start with a letter or digit and contain only letters, digits, '-' and '_' (max 64)",
		),
]);

export const domainCertResolver = z.union([
	z.literal(""),
	z
		.string()
		.regex(
			DOMAIN_CERT_RESOLVER_REGEX,
			"Certificate resolver must start with a letter or digit and contain only letters, digits, '.', '-' and '_' (max 64)",
		),
]);

// A Traefik middleware reference: "name" or "name@provider" (rate-limit@file).
export const domainMiddlewareRef = z
	.string()
	.regex(
		DOMAIN_MIDDLEWARE_REF_REGEX,
		"Middleware must be a name such as 'auth' or 'auth@file' (letters, digits, '.', '-' and '_', optional @provider, max 128)",
	);

/**
 * First problem with the token fields of a domain row, or null. For the sinks
 * that write rows without going through the zod schemas (template imports,
 * createDomain / updateDomainById callers). Only the fields present are checked.
 */
export const getDomainTokenError = (row: {
	customEntrypoint?: unknown;
	customCertResolver?: unknown;
	middlewares?: unknown;
}): string | null => {
	if (row.customEntrypoint !== undefined && row.customEntrypoint !== null) {
		const result = domainEntrypoint.safeParse(row.customEntrypoint);
		if (!result.success)
			return result.error.issues[0]?.message ?? "Invalid entrypoint";
	}
	if (row.customCertResolver !== undefined && row.customCertResolver !== null) {
		const result = domainCertResolver.safeParse(row.customCertResolver);
		if (!result.success) {
			return result.error.issues[0]?.message ?? "Invalid certificate resolver";
		}
	}
	if (row.middlewares !== undefined && row.middlewares !== null) {
		const result = z.array(domainMiddlewareRef).safeParse(row.middlewares);
		if (!result.success)
			return result.error.issues[0]?.message ?? "Invalid middlewares";
	}
	return null;
};

export const domain = z
	.object({
		host: z
			.string()
			.min(1, { message: "Add a hostname" })
			.refine((val) => val === val.trim(), {
				message: "Domain name cannot have leading or trailing spaces",
			})
			.transform((val) => val.trim())
			// Wildcard-aware hostname validation ("*.example.com" is valid, the
			// wildcard placement rules reject "bad*.x.com", "*.*.com", etc.).
			// Kept at field level so apiCreateDomain/apiUpdateDomain inherit it.
			.superRefine((val, ctx) => {
				const error = getDomainHostError(val);
				if (error) {
					ctx.addIssue({
						code: z.ZodIssueCode.custom,
						message: error,
					});
				}
			}),
		path: domainPath.min(1).optional(),
		internalPath: domainPath.optional(),
		stripPath: z.boolean().optional(),
		port: z
			.number()
			.min(1, { message: "Port must be at least 1" })
			.max(65535, { message: "Port must be 65535 or below" })
			.optional(),
		https: z.boolean().optional(),
		certificateType: z.enum(["letsencrypt", "none", "custom"]).optional(),
		customEntrypoint: domainEntrypoint.nullish(),
		customCertResolver: domainCertResolver,
		middlewares: z.array(domainMiddlewareRef).optional(),
	})
	.superRefine((input, ctx) => {
		if (input.https && !input.certificateType) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["certificateType"],
				message: "Required",
			});
		}

		if (input.certificateType === "custom" && !input.customCertResolver) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["customCertResolver"],
				message: "Required when certificate type is custom",
			});
		}

		// Validate stripPath requires a valid path
		if (input.stripPath && (!input.path || input.path === "/")) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["stripPath"],
				message:
					"Strip path can only be enabled when a path other than '/' is specified",
			});
		}

		// Validate internalPath starts with /
		if (
			input.internalPath &&
			input.internalPath !== "/" &&
			!input.internalPath.startsWith("/")
		) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["internalPath"],
				message: "Internal path must start with '/'",
			});
		}

		// Wildcard placement rules are enforced in the field-level host check
		// (getDomainHostError), so they also apply to schemas that only inherit
		// the field via .shape/.pick (e.g. apiCreateDomain).
	});

export const domainCompose = z
	.object({
		host: z
			.string()
			.min(1, { message: "Add a hostname" })
			.refine((val) => val === val.trim(), {
				message: "Domain name cannot have leading or trailing spaces",
			})
			.transform((val) => val.trim())
			// Wildcard-aware hostname validation ("*.example.com" is valid, the
			// wildcard placement rules reject "bad*.x.com", "*.*.com", etc.).
			// Kept at field level so apiCreateDomain/apiUpdateDomain inherit it.
			.superRefine((val, ctx) => {
				const error = getDomainHostError(val);
				if (error) {
					ctx.addIssue({
						code: z.ZodIssueCode.custom,
						message: error,
					});
				}
			}),
		path: domainPath.min(1).optional(),
		internalPath: domainPath.optional(),
		stripPath: z.boolean().optional(),
		port: z
			.number()
			.min(1, { message: "Port must be at least 1" })
			.max(65535, { message: "Port must be 65535 or below" })
			.optional(),
		https: z.boolean().optional(),
		certificateType: z.enum(["letsencrypt", "none", "custom"]).optional(),
		customEntrypoint: domainEntrypoint.nullish(),
		customCertResolver: domainCertResolver,
		serviceName: z.string().min(1, { message: "Service name is required" }),
		middlewares: z.array(domainMiddlewareRef).optional(),
	})
	.superRefine((input, ctx) => {
		if (input.https && !input.certificateType) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["certificateType"],
				message: "Required",
			});
		}

		if (input.certificateType === "custom" && !input.customCertResolver) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["customCertResolver"],
				message: "Required when certificate type is custom",
			});
		}

		// Validate stripPath requires a valid path
		if (input.stripPath && (!input.path || input.path === "/")) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["stripPath"],
				message:
					"Strip path can only be enabled when a path other than '/' is specified",
			});
		}

		// Validate internalPath starts with /
		if (
			input.internalPath &&
			input.internalPath !== "/" &&
			!input.internalPath.startsWith("/")
		) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["internalPath"],
				message: "Internal path must start with '/'",
			});
		}

		// Wildcard placement rules are enforced in the field-level host check
		// (getDomainHostError), so they also apply to schemas that only inherit
		// the field via .shape/.pick (e.g. apiCreateDomain).
	});
