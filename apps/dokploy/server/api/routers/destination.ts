import {
	assertServerAccess,
	createDestination,
	execAsync,
	execAsyncRemote,
	findDestinationById,
	getRclonePathAndFlags,
	IS_CLOUD,
	quoteAdditionalFlags,
	removeDestinationById,
	updateDestinationById,
} from "@dokploy/server";
import { db } from "@dokploy/server/db";
import { isEncrypted } from "@dokploy/server/lib/encryption";
import type { Destination } from "@dokploy/server/services/destination";
import { TRPCError } from "@trpc/server";
import { desc, eq } from "drizzle-orm";
import { quote } from "shell-quote";
import {
	createTRPCRouter,
	requireSensitiveVerification,
	withPermission,
} from "@/server/api/trpc";
import { audit } from "@/server/api/utils/audit";
import { assertServerInOrganization } from "@/server/api/utils/server-org-scope";
import {
	apiCreateDestination,
	apiFindOneDestination,
	apiRemoveDestination,
	apiUpdateDestination,
	destinations,
	ENCRYPTION_KEY_LENGTH_MESSAGE,
	MIN_ENCRYPTION_KEY_LENGTH,
} from "@/server/db/schema";

const assertEncryptionKeyPresent = (
	encryptionEnabled: boolean | undefined,
	encryptionKey: string | null | undefined,
) => {
	if (encryptionEnabled && !encryptionKey) {
		throw new TRPCError({
			code: "BAD_REQUEST",
			message: "An encryption key is required to encrypt backups",
		});
	}
};

// A password that could not be decrypted (another ENCRYPTION_KEY) is never
// shown as its ciphertext.
const withReadableKey = (destination: Destination) => ({
	...destination,
	encryptionKey:
		destination.encryptionKey && isEncrypted(destination.encryptionKey)
			? ""
			: destination.encryptionKey,
	encryptionPassword2:
		destination.encryptionPassword2 &&
		isEncrypted(destination.encryptionPassword2)
			? ""
			: destination.encryptionPassword2,
});

export const destinationRouter = createTRPCRouter({
	create: withPermission("destination", "create")
		.use(requireSensitiveVerification)
		.input(apiCreateDestination)
		.mutation(async ({ input, ctx }) => {
			assertEncryptionKeyPresent(input.encryptionEnabled, input.encryptionKey);
			try {
				const result = await createDestination(
					input,
					ctx.session.activeOrganizationId,
				);
				await audit(ctx, {
					action: "create",
					resourceType: "destination",
					resourceId: result.destinationId,
					resourceName: input.name,
				});
				return result;
			} catch (error) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "Error creating the destination",
					cause: error,
				});
			}
		}),
	testConnection: withPermission("destination", "create")
		.input(apiCreateDestination)
		.mutation(async ({ input, ctx }) => {
			await assertServerAccess(ctx.session, input.serverId ?? null);
			const {
				secretAccessKey,
				bucket,
				region,
				endpoint,
				accessKey,
				provider,
				additionalFlags,
			} = input;
			// The rclone probe runs over SSH on `input.serverId`; guard it before
			// the try/catch below, which rewrites every error to BAD_REQUEST.
			await assertServerInOrganization(
				input.serverId,
				ctx.session?.activeOrganizationId,
			);
			try {
				const { flags: rcloneFlags, path: rcloneDestination } =
					await getRclonePathAndFlags(
						{
							secretAccessKey,
							bucket,
							region,
							endpoint,
							accessKey,
							provider,
						} as any,
						"",
					);

				rcloneFlags.push(
					"--retries 1",
					"--low-level-retries 1",
					"--timeout 10s",
					"--contimeout 5s",
				);

				rcloneFlags.push(...quoteAdditionalFlags(additionalFlags));
				const rcloneCommand = `rclone ls ${rcloneFlags.join(" ")} ${quote([rcloneDestination])}`;

				if (IS_CLOUD && !input.serverId) {
					throw new TRPCError({
						code: "NOT_FOUND",
						message: "Server not found",
					});
				}

				if (IS_CLOUD) {
					await execAsyncRemote(input.serverId || "", rcloneCommand);
				} else {
					await execAsync(rcloneCommand);
				}
			} catch (error) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message:
						error instanceof Error
							? error?.message
							: "Error connecting to bucket",
					cause: error,
				});
			}
		}),
	one: withPermission("destination", "read")
		.input(apiFindOneDestination)
		.query(async ({ input, ctx }) => {
			const destination = await findDestinationById(input.destinationId);
			if (destination.organizationId !== ctx.session.activeOrganizationId) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not allowed to access this destination",
				});
			}
			return withReadableKey(destination);
		}),
	all: withPermission("destination", "read").query(async ({ ctx }) => {
		const result = await db.query.destinations.findMany({
			where: eq(destinations.organizationId, ctx.session.activeOrganizationId),
			orderBy: [desc(destinations.createdAt)],
		});
		return result.map(withReadableKey);
	}),
	remove: withPermission("destination", "delete")
		.use(requireSensitiveVerification)
		.input(apiRemoveDestination)
		.mutation(async ({ input, ctx }) => {
			try {
				const destination = await findDestinationById(input.destinationId);

				if (destination.organizationId !== ctx.session.activeOrganizationId) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not allowed to delete this destination",
					});
				}
				const result = await removeDestinationById(
					input.destinationId,
					ctx.session.activeOrganizationId,
				);
				await audit(ctx, {
					action: "delete",
					resourceType: "destination",
					resourceId: input.destinationId,
					resourceName: destination.name,
				});
				return result;
			} catch (error) {
				throw error;
			}
		}),
	update: withPermission("destination", "create")
		.use(requireSensitiveVerification)
		.input(apiUpdateDestination)
		.mutation(async ({ input, ctx }) => {
			try {
				const destination = await findDestinationById(input.destinationId);
				if (destination.organizationId !== ctx.session.activeOrganizationId) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not allowed to update this destination",
					});
				}
				// Upstream #6211: a stored key never changes, or the backups it
				// encrypted could no longer be restored. The fork's second
				// password (salt) is part of the same crypt config and follows the
				// key: fixed once a key is stored.
				// A blank value means "keep the stored one": withReadableKey sends
				// the form a blank for a password it could not decrypt, and the
				// stored value is never written over below.
				const isBlank = (value: string | null | undefined) =>
					value === undefined || value === null || value.trim() === "";
				if (
					destination.encryptionKey &&
					!isBlank(input.encryptionKey) &&
					input.encryptionKey !== destination.encryptionKey
				) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: "The encryption key cannot be changed",
					});
				}
				if (
					destination.encryptionKey &&
					!isBlank(input.encryptionPassword2) &&
					input.encryptionPassword2 !== (destination.encryptionPassword2 ?? "")
				) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: "The second encryption password cannot be changed",
					});
				}
				if (
					!destination.encryptionKey &&
					input.encryptionKey &&
					input.encryptionKey.length < MIN_ENCRYPTION_KEY_LENGTH
				) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: ENCRYPTION_KEY_LENGTH_MESSAGE,
					});
				}
				assertEncryptionKeyPresent(
					input.encryptionEnabled,
					input.encryptionKey || destination.encryptionKey,
				);
				const result = await updateDestinationById(input.destinationId, {
					...input,
					encryptionKey: destination.encryptionKey
						? undefined
						: input.encryptionKey,
					encryptionPassword2: destination.encryptionKey
						? undefined
						: input.encryptionPassword2,
					organizationId: ctx.session.activeOrganizationId,
				});
				await audit(ctx, {
					action: "update",
					resourceType: "destination",
					resourceId: input.destinationId,
					resourceName: input.name,
				});
				return result;
			} catch (error) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message:
						error instanceof Error
							? error?.message
							: "Error connecting to bucket",
					cause: error,
				});
			}
		}),
});
