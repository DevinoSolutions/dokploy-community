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
import { encryptedText } from "./utils";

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
	// Encryption settings (rclone crypt) — destination-side encryption at rest.
	// Upstream v0.31.8 (#6211) uses the same two columns for the same rclone
	// crypt password. Both passwords are stored encrypted (enc:v1:, like
	// upstream's encryptionKey); a plaintext value saved before is still read as
	// is (lib/encryption.ts decrypts only enc:v1: values).
	encryptionEnabled: boolean("encryptionEnabled").notNull().default(false),
	encryptionKey: encryptedText("encryptionKey"),
	// Optional salt password for additional security (recommended by rclone)
	encryptionPassword2: encryptedText("encryptionPassword2"),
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
});

const notStoredCiphertext = (value: string) => !value.startsWith("enc:v1:");

// Encryption settings (rclone crypt) are optional at the API layer. The
// passwords can never be a stored ciphertext (upstream #6211). A new key needs
// 16 characters (upstream rule); an update may carry the destination's stored
// key unchanged whatever its length (keys saved before this rule), and the
// router refuses to change a stored key (destination router, update).
const encryptionFields = {
	encryptionEnabled: z.boolean().optional(),
	encryptionKey: z
		.string()
		.refine(notStoredCiphertext, "Invalid encryption key")
		.optional(),
	encryptionPassword2: z
		.string()
		.refine(notStoredCiphertext, "Invalid encryption password")
		.optional(),
	filenameEncryption: z.enum(["standard", "obfuscate", "off"]).optional(),
	directoryNameEncryption: z.boolean().optional(),
};

export const MIN_ENCRYPTION_KEY_LENGTH = 16;
export const ENCRYPTION_KEY_LENGTH_MESSAGE =
	"The encryption key must be at least 16 characters";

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
	})
	.required()
	.extend({
		serverId: z.string().optional(),
		...encryptionFields,
	})
	.superRefine((data, ctx) => {
		const isGenericRclone = data.provider === GENERIC_RCLONE_PROVIDER;

		if (
			data.encryptionKey &&
			data.encryptionKey.length < MIN_ENCRYPTION_KEY_LENGTH
		) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["encryptionKey"],
				message: ENCRYPTION_KEY_LENGTH_MESSAGE,
			});
		}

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
	})
	.required()
	.extend({
		serverId: z.string().optional(),
		...encryptionFields,
	});
