import {
	assertCanUpdateGitProvider,
	assertGitProviderAccess,
	canViewGitProviderSecrets,
	createGitlab,
	findGitlabById,
	getAccessibleGitProviderIds,
	getGitlabBranches,
	getGitlabMergeRequests,
	getGitlabRepositories,
	haveGitlabRequirements,
	testGitlabConnection,
	updateGitlab,
	updateGitProvider,
} from "@dokploy/server";
import { db } from "@dokploy/server/db";
import { TRPCError } from "@trpc/server";
import {
	createTRPCRouter,
	protectedProcedure,
	requireSensitiveVerification,
	withPermission,
} from "@/server/api/trpc";
import { audit } from "@/server/api/utils/audit";
import {
	apiCreateGitlab,
	apiFindGitlabBranches,
	apiFindGitlabMergeRequests,
	apiFindOneGitlab,
	apiGitlabTestConnection,
	apiUpdateGitlab,
} from "@/server/db/schema";

export const gitlabRouter = createTRPCRouter({
	create: withPermission("gitProviders", "create")
		.use(requireSensitiveVerification)
		.input(apiCreateGitlab)
		.mutation(async ({ input, ctx }) => {
			try {
				const result = await createGitlab(
					input,
					ctx.session.activeOrganizationId,
					ctx.session.userId,
				);

				await audit(ctx, {
					action: "create",
					resourceType: "gitProvider",
					resourceName: input.name,
				});

				return result;
			} catch (error) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: "Error creating this Gitlab provider",
					cause: error,
				});
			}
		}),
	one: protectedProcedure
		.input(apiFindOneGitlab)
		.query(async ({ input, ctx }) => {
			const gitlab = await findGitlabById(input.gitlabId);
			await assertGitProviderAccess(ctx.session, gitlab.gitProvider);

			if (!(await canViewGitProviderSecrets(ctx.session, gitlab.gitProvider))) {
				return {
					...gitlab,
					secret: null,
					accessToken: null,
					refreshToken: null,
					// Authenticates /api/deploy/gitlab: whoever holds it can trigger deploys.
					webhookSecret: null,
				};
			}

			return gitlab;
		}),
	gitlabProviders: protectedProcedure.query(async ({ ctx }) => {
		const accessibleIds = await getAccessibleGitProviderIds(ctx.session);

		let result = await db.query.gitlab.findMany({
			with: {
				gitProvider: true,
			},
		});

		result = result.filter((provider) => {
			return (
				provider.gitProvider.organizationId ===
					ctx.session.activeOrganizationId &&
				accessibleIds.has(provider.gitProvider.gitProviderId)
			);
		});
		const filtered = result
			.filter((provider) => haveGitlabRequirements(provider))
			.map((provider) => {
				return {
					gitlabId: provider.gitlabId,
					gitProvider: {
						...provider.gitProvider,
					},
					gitlabUrl: provider.gitlabUrl,
				};
			});

		return filtered;
	}),
	getGitlabRepositories: protectedProcedure
		.input(apiFindOneGitlab)
		.query(async ({ input, ctx }) => {
			const gitlab = await findGitlabById(input.gitlabId);
			await assertGitProviderAccess(ctx.session, gitlab.gitProvider);
			return await getGitlabRepositories(input.gitlabId);
		}),

	getGitlabBranches: protectedProcedure
		.input(apiFindGitlabBranches)
		.query(async ({ input, ctx }) => {
			if (input.gitlabId) {
				const gitlab = await findGitlabById(input.gitlabId);
				await assertGitProviderAccess(ctx.session, gitlab.gitProvider);
			}
			return await getGitlabBranches(input);
		}),
	getGitlabMergeRequests: protectedProcedure
		.input(apiFindGitlabMergeRequests)
		.query(async ({ input, ctx }) => {
			if (input.gitlabId) {
				const gitlab = await findGitlabById(input.gitlabId);
				await assertGitProviderAccess(ctx.session, gitlab.gitProvider);
			}
			return await getGitlabMergeRequests(input);
		}),
	testConnection: protectedProcedure
		.input(apiGitlabTestConnection)
		.mutation(async ({ input, ctx }) => {
			try {
				const gitlab = await findGitlabById(input.gitlabId);
				await assertGitProviderAccess(ctx.session, gitlab.gitProvider);
				const result = await testGitlabConnection(input);

				return `Found ${result} repositories`;
			} catch (error) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: error instanceof Error ? error?.message : `Error: ${error}`,
				});
			}
		}),
	update: withPermission("gitProviders", "create")
		.use(requireSensitiveVerification)
		.input(apiUpdateGitlab)
		.mutation(async ({ input, ctx }) => {
			// The provider row is addressed by id: it has to belong to the caller's
			// organization before it is rewritten (updateGitProvider re-assigns the
			// organization), and its own gitProviderId is the one that is updated.
			const gitlab = await findGitlabById(input.gitlabId);
			await assertCanUpdateGitProvider(ctx.session, gitlab.gitProvider);
			if (input.name) {
				await updateGitProvider(gitlab.gitProviderId, {
					name: input.name,
					organizationId: ctx.session.activeOrganizationId,
				});

				await updateGitlab(input.gitlabId, {
					...input,
					gitProviderId: gitlab.gitProviderId,
				});
			} else {
				await updateGitlab(input.gitlabId, {
					...input,
					gitProviderId: gitlab.gitProviderId,
				});
			}

			await audit(ctx, {
				action: "update",
				resourceType: "gitProvider",
				resourceId: gitlab.gitProviderId,
				resourceName: input.name,
			});
		}),
});
