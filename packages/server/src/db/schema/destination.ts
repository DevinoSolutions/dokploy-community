import { relations } from "drizzle-orm";
import { boolean, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { createInsertSchema } from "drizzle-zod";
import { nanoid } from "nanoid";
import { z } from "zod";
import {
	ADDITIONAL_FLAG_ERROR,
	ADDITIONAL_FLAG_REGEX,
	GENERIC_RCLONE_PROVIDER,
} from "../validations/destination";
import { organization } from "./account";
import { backups } from "./backups";

export const destinations = pgTable("destination", {
	destinationId: text("destinationId")
		.notNull()
		.primaryKey()
		.$defaultFn(() => nanoid()),
	name: text("name").notNull(),
	provider: text("provider"),
	accessKey: text("accessKey").notNull(),
	secretAccessKey: text("secretAccessKey").notNull(),
	bucket: text("bucket").notNull(),
	region: text("region").notNull(),
	endpoint: text("endpoint").notNull(),
	additionalFlags: text("additionalFlags").array(),
	organizationId: text("organizationId")
		.notNull()
		.references(() => organization.id, { onDelete: "cascade" }),
	createdAt: timestamp("createdAt").notNull().defaultNow(),
	// Encryption settings (rclone crypt)
	encryptionEnabled: boolean("encryptionEnabled").notNull().default(false),
	encryptionKey: text("encryptionKey"),
	// Optional salt password for additional security (recommended by rclone)
	encryptionPassword2: text("encryptionPassword2"),
	// Filename encryption: "standard" (encrypt), "obfuscate", or "off"
	filenameEncryption: text("filenameEncryption").notNull().default("off"),
	// Whether to encrypt directory names (only applies if filenameEncryption is not "off")
	directoryNameEncryption: boolean("directoryNameEncryption")
		.notNull()
		.default(false),
});

export const destinationsRelations = relations(
	destinations,
	({ many, one }) => ({
		backups: many(backups),
		organization: one(organization, {
			fields: [destinations.organizationId],
			references: [organization.id],
		}),
	}),
);

const createSchema = createInsertSchema(destinations, {
	destinationId: z.string(),
	name: z.string().min(1),
	provider: z.string(),
	accessKey: z.string(),
	bucket: z.string(),
	endpoint: z.string(),
	secretAccessKey: z.string(),
	region: z.string(),
	additionalFlags: z
		.array(z.string().regex(ADDITIONAL_FLAG_REGEX, ADDITIONAL_FLAG_ERROR))
		.default([]),
	encryptionEnabled: z.boolean().optional(),
	encryptionKey: z.string().optional(),
	encryptionPassword2: z.string().optional(),
	filenameEncryption: z.enum(["standard", "obfuscate", "off"]).optional(),
	directoryNameEncryption: z.boolean().optional(),
});

export const apiCreateDestination = createSchema
	.pick({
		name: true,
		provider: true,
		accessKey: true,
		bucket: true,
		region: true,
		endpoint: true,
		secretAccessKey: true,
		additionalFlags: true,
		encryptionEnabled: true,
		encryptionKey: true,
		encryptionPassword2: true,
		filenameEncryption: true,
		directoryNameEncryption: true,
	})
	.required()
	.extend({
		serverId: z.string().optional(),
	})
	.superRefine((data, ctx) => {
		const isGenericRclone = data.provider === GENERIC_RCLONE_PROVIDER;

		if (!data.provider?.trim()) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["provider"],
				message: "Provider is required",
			});
		}

		if (!data.bucket?.trim()) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["bucket"],
				message: "Bucket is required",
			});
		}

		if (!isGenericRclone && !data.accessKey?.trim()) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["accessKey"],
				message: "Access Key Id is required",
			});
		}

		if (!isGenericRclone && !data.secretAccessKey?.trim()) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["secretAccessKey"],
				message: "Secret Access Key is required",
			});
		}

		if (!isGenericRclone && !data.endpoint?.trim()) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["endpoint"],
				message: "Endpoint is required",
			});
		}
		encryptionEnabled: z.boolean().optional(),
		encryptionKey: z.string().optional(),
		encryptionPassword2: z.string().optional(),
		filenameEncryption: z.enum(["standard", "obfuscate", "off"]).optional(),
		directoryNameEncryption: z.boolean().optional(),
	});

export const apiFindOneDestination = z.object({
	destinationId: z.string().min(1),
});

export const apiRemoveDestination = createSchema
	.pick({
		destinationId: true,
	})
	.required();

export const apiUpdateDestination = createSchema
	.pick({
		name: true,
		accessKey: true,
		bucket: true,
		region: true,
		endpoint: true,
		secretAccessKey: true,
		destinationId: true,
		provider: true,
		additionalFlags: true,
		encryptionEnabled: true,
		encryptionKey: true,
		encryptionPassword2: true,
		filenameEncryption: true,
		directoryNameEncryption: true,
	})
	.required()
	.extend({
		serverId: z.string().optional(),
		encryptionEnabled: z.boolean().optional(),
		encryptionKey: z.string().optional(),
		encryptionPassword2: z.string().optional(),
		filenameEncryption: z.enum(["standard", "obfuscate", "off"]).optional(),
		directoryNameEncryption: z.boolean().optional(),
	});
