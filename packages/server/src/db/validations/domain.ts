import { z } from "zod";
import { getDomainHostError } from "../../utils/hostname-validation";

export const domainPath = z
	.string()
	.regex(
		/^(\/[^`\s$]*)?$/,
		"Path must start with '/' and cannot contain spaces, backticks or '$'",
	);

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
		customCertResolver: z.string(),
		middlewares: z.array(z.string()).optional(),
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
		customCertResolver: z.string(),
		serviceName: z.string().min(1, { message: "Service name is required" }),
		middlewares: z.array(z.string()).optional(),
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
