import {
	assembleProjectExport,
	assertCanCopyServiceGitProviders,
	assertServiceCopyReferencesInOrganization,
	createApplication,
	createBackup,
	createCompose,
	createDomain,
	createLibsql,
	createMariadb,
	createMongo,
	createMount,
	createMysql,
	createPort,
	createPostgres,
	createPreviewDeployment,
	createProject,
	createRedirect,
	createRedis,
	createSecurity,
	deleteProject,
	environmentHasAccessedService,
	filterEnvironmentServices,
	findApplicationById,
	findComposeById,
	findEnvironmentById,
	findLibsqlById,
	findMariadbById,
	findMongoById,
	findMountsByApplicationId,
	findMySqlById,
	findPostgresById,
	findProjectById,
	findRedisById,
	findUserById,
	hasActiveCloudServers,
	IS_CLOUD,
	resolveGeneratedDomainBase,
	updateProjectById,
	updateUser,
} from "@dokploy/server";
import { db } from "@dokploy/server/db";
import type { ServiceType } from "@dokploy/server/db/schema/mount";
import { copiedSourceType } from "@dokploy/server/services/gha-connect/provider";
import {
	addNewEnvironment,
	addNewProject,
	assertProjectInOrganization,
	assertServiceInOrganization,
	checkPermission,
	checkProjectAccess,
	checkServicePermissionAndAccess,
	findMemberByUserId,
	hasPermission,
	getDomainRestriction,
	isDomainAllowed,
	previewViolation,
	stripTraefikLabels,
} from "@dokploy/server/services/permission";
import {
	findProjectWildcardConfig,
	serviceColumns,
} from "@dokploy/server/services/project";
import { isPrivilegedVolumeRole } from "@dokploy/server/utils/volume-backups/binding";
import { normalizeWildcardBaseDomain } from "@dokploy/server/utils/wildcard-domain-base";
import { TRPCError } from "@trpc/server";
import { and, desc, eq, ilike, or, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { z } from "zod";
import {
	createTRPCRouter,
	protectedProcedure,
	requireSensitiveVerification,
	withPermission,
} from "@/server/api/trpc";
import { audit } from "@/server/api/utils/audit";
import {
	assertBindMountAllowed,
	hasPermissionSettings,
} from "@/server/api/utils/bind-mount";
import {
	apiCreateProject,
	apiFindOneProject,
	apiRemoveProject,
	apiUpdateProject,
	apiUpdateProjectWildcardDomain,
	applications,
	compose,
	environments,
	libsql,
	mariadb,
	mongo,
	mysql,
	postgres,
	projects,
	redis,
} from "@/server/db/schema";
import { getBillingStatus, hasPlanAccess } from "@/server/utils/billing";

export const projectRouter = createTRPCRouter({
	create: protectedProcedure
		.input(apiCreateProject)
		.mutation(async ({ ctx, input }) => {
			try {
				await checkProjectAccess(ctx, "create");

				const admin = await findUserById(ctx.user.ownerId);

				if (
					IS_CLOUD &&
					admin.serversQuantity === 0 &&
					!(await hasActiveCloudServers(ctx.session.activeOrganizationId))
				) {
					throw new TRPCError({
						code: "NOT_FOUND",
						message: "No servers available, Please subscribe to a plan",
					});
				}

				const project = await createProject(
					input,
					ctx.session.activeOrganizationId,
				);
				await addNewProject(ctx, project.project.projectId);

				// `createProject` always returns the production environment it
				// created (it throws otherwise), so this is never the empty string
				// the previous `|| ""` fallback implied. The allow-list writers now
				// fail closed on ids they cannot resolve to the active
				// organization, so an empty id would raise instead of persisting a
				// junk entry.
				await addNewEnvironment(ctx, project.environment.environmentId);

				await audit(ctx, {
					action: "create",
					resourceType: "project",
					resourceId: project.project.projectId,
					resourceName: project.project.name,
				});
				return project;
			} catch (error) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: `Error creating the project: ${error instanceof Error ? error.message : error}`,
					cause: error,
				});
			}
		}),

	one: protectedProcedure
		.input(apiFindOneProject)
		.query(async ({ input, ctx }) => {
			if (ctx.user.role !== "owner" && ctx.user.role !== "admin") {
				const { accessedServices, accessedProjects, accessedEnvironments } =
					await findMemberByUserId(
						ctx.user.id,
						ctx.session.activeOrganizationId,
					);

				// Fork (#183): service- or environment-level access opens the project
				// too, so the gate cannot be a pre-check on `accessedProjects` alone
				// (upstream's shape) — load the access-filtered tree first, then
				// decide. Column projections come from upstream #5103: selecting a
				// service table in full alongside nested relations blows Postgres'
				// 100-argument `json_build_array` limit.
				const project = await db.query.projects.findFirst({
					where: and(
						eq(projects.projectId, input.projectId),
						eq(projects.organizationId, ctx.session.activeOrganizationId),
					),
					with: {
						environments: {
							with: {
								applications: {
									columns: {
										...serviceColumns,
										applicationId: true,
										icon: true,
									},
									with: { server: { columns: { name: true } } },
									where: buildServiceFilter(
										applications.applicationId,
										accessedServices,
									),
								},
								compose: {
									columns: {
										...serviceColumns,
										composeId: true,
										composeStatus: true,
									},
									with: { server: { columns: { name: true } } },
									where: buildServiceFilter(
										compose.composeId,
										accessedServices,
									),
								},
								libsql: {
									columns: { ...serviceColumns, libsqlId: true },
									with: { server: { columns: { name: true } } },
									where: buildServiceFilter(libsql.libsqlId, accessedServices),
								},
								mariadb: {
									columns: { ...serviceColumns, mariadbId: true },
									with: { server: { columns: { name: true } } },
									where: buildServiceFilter(
										mariadb.mariadbId,
										accessedServices,
									),
								},
								mongo: {
									columns: { ...serviceColumns, mongoId: true },
									with: { server: { columns: { name: true } } },
									where: buildServiceFilter(mongo.mongoId, accessedServices),
								},
								mysql: {
									columns: { ...serviceColumns, mysqlId: true },
									with: { server: { columns: { name: true } } },
									where: buildServiceFilter(mysql.mysqlId, accessedServices),
								},
								postgres: {
									columns: { ...serviceColumns, postgresId: true },
									with: { server: { columns: { name: true } } },
									where: buildServiceFilter(
										postgres.postgresId,
										accessedServices,
									),
								},
								redis: {
									columns: { ...serviceColumns, redisId: true },
									with: { server: { columns: { name: true } } },
									where: buildServiceFilter(redis.redisId, accessedServices),
								},
							},
						},
						projectTags: {
							with: {
								tag: true,
							},
						},
					},
				});

				if (!project) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You don't have access to this project",
					});
				}

				const hasProjectAccess = accessedProjects.includes(input.projectId);
				const hasEnvironmentAccess = project.environments.some((environment) =>
					accessedEnvironments.includes(environment.environmentId),
				);
				const hasServiceAccess = project.environments.some((environment) =>
					environmentHasAccessedService(environment, accessedServices),
				);

				if (!hasProjectAccess && !hasEnvironmentAccess && !hasServiceAccess) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You don't have access to this project",
					});
				}

				return {
					...project,
					environments: project.environments.map((environment) =>
						filterEnvironmentServices(environment, accessedServices),
					),
				};
			}
			const project = await findProjectById(input.projectId);

			if (project.organizationId !== ctx.session.activeOrganizationId) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to access this project",
				});
			}
			return project;
		}),
	export: protectedProcedure
		.input(
			z.object({
				projectId: z.string().min(1),
				includeSecrets: z.boolean().default(false),
			}),
		)
		.query(async ({ input, ctx }) => {
			// `includeSecrets` puts every environment variable, registry and
			// database password, deploy token and basic-auth password of the project
			// into the file. Reading a project does not include that: only a caller
			// who may edit services gets it, the same rule as `application.one`
			// uses for the registry password (T-19588). Refused, not stripped, so
			// nobody downloads a file they think is complete.
			if (
				input.includeSecrets &&
				!(await hasPermission(ctx, { service: ["create"] }))
			) {
				throw new TRPCError({
					code: "FORBIDDEN",
					message: "You are not allowed to export secrets",
				});
			}
			// Mirror the read-access semantics of `project.one`.
			if (ctx.user.role !== "owner" && ctx.user.role !== "admin") {
				const { accessedProjects } = await findMemberByUserId(
					ctx.user.id,
					ctx.session.activeOrganizationId,
				);
				if (!accessedProjects.includes(input.projectId)) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You don't have access to this project",
					});
				}
			}

			const project = await findProjectById(input.projectId);

			if (project.organizationId !== ctx.session.activeOrganizationId) {
				throw new TRPCError({
					code: "UNAUTHORIZED",
					message: "You are not authorized to access this project",
				});
			}

			// Load every service's full nested configuration through its own
			// top-level finder. Calling the finders individually (rather than a
			// single deeply-nested query) mirrors `project.duplicate` and avoids
			// the Postgres 54023 error triggered by nesting the 100-column
			// `applications` row inside another relation.
			const environments = await Promise.all(
				project.environments.map(async (environment) => {
					const [
						applications,
						compose,
						postgres,
						mysql,
						mariadb,
						mongo,
						redis,
						libsql,
					] = await Promise.all([
						Promise.all(
							environment.applications.map((service) =>
								findApplicationById(service.applicationId),
							),
						),
						Promise.all(
							environment.compose.map((service) =>
								findComposeById(service.composeId),
							),
						),
						Promise.all(
							environment.postgres.map((service) =>
								findPostgresById(service.postgresId),
							),
						),
						Promise.all(
							environment.mysql.map((service) =>
								findMySqlById(service.mysqlId),
							),
						),
						Promise.all(
							environment.mariadb.map((service) =>
								findMariadbById(service.mariadbId),
							),
						),
						Promise.all(
							environment.mongo.map((service) =>
								findMongoById(service.mongoId),
							),
						),
						Promise.all(
							environment.redis.map((service) =>
								findRedisById(service.redisId),
							),
						),
						Promise.all(
							environment.libsql.map((service) =>
								findLibsqlById(service.libsqlId),
							),
						),
					]);

					return {
						name: environment.name,
						description: environment.description,
						env: environment.env ?? null,
						services: {
							applications,
							compose,
							postgres,
							mysql,
							mariadb,
							mongo,
							redis,
							libsql,
						},
					};
				}),
			);

			const result = assembleProjectExport(
				{
					project: {
						name: project.name,
						description: project.description,
						env: project.env ?? null,
					},
					environments,
				},
				input.includeSecrets,
			);

			await audit(ctx, {
				action: "export",
				resourceType: "project",
				resourceId: project.projectId,
				resourceName: project.name,
				metadata: { includeSecrets: input.includeSecrets },
			});

			return result;
		}),
	all: protectedProcedure.query(async ({ ctx }) => {
		if (ctx.user.role !== "owner" && ctx.user.role !== "admin") {
			const { accessedProjects, accessedEnvironments, accessedServices } =
				await findMemberByUserId(ctx.user.id, ctx.session.activeOrganizationId);

			if (accessedProjects.length === 0) {
				return [];
			}

			const environmentFilter =
				accessedEnvironments.length === 0
					? sql`false`
					: sql`${environments.environmentId} IN (${sql.join(
							accessedEnvironments.map((envId) => sql`${envId}`),
							sql`, `,
						)})`;

			return await db.query.projects.findMany({
				where: and(
					sql`${projects.projectId} IN (${sql.join(
						accessedProjects.map((projectId) => sql`${projectId}`),
						sql`, `,
					)})`,
					eq(projects.organizationId, ctx.session.activeOrganizationId),
				),
				with: {
					environments: {
						where: environmentFilter,
						with: {
							applications: {
								where: buildServiceFilter(
									applications.applicationId,
									accessedServices,
								),
								columns: {
									applicationId: true,
									name: true,
									applicationStatus: true,
								},
								with: {
									domains: {
										columns: {
											host: true,
											https: true,
										},
									},
								},
							},
							libsql: {
								where: buildServiceFilter(libsql.libsqlId, accessedServices),
								columns: {
									libsqlId: true,
									name: true,
									applicationStatus: true,
								},
							},
							mariadb: {
								where: buildServiceFilter(mariadb.mariadbId, accessedServices),
								columns: {
									mariadbId: true,
									name: true,
									applicationStatus: true,
								},
							},
							mongo: {
								where: buildServiceFilter(mongo.mongoId, accessedServices),
								columns: {
									mongoId: true,
									name: true,
									applicationStatus: true,
								},
							},
							mysql: {
								where: buildServiceFilter(mysql.mysqlId, accessedServices),
								columns: {
									mysqlId: true,
									name: true,
									applicationStatus: true,
								},
							},
							postgres: {
								where: buildServiceFilter(
									postgres.postgresId,
									accessedServices,
								),
								columns: {
									postgresId: true,
									name: true,
									applicationStatus: true,
								},
							},
							redis: {
								where: buildServiceFilter(redis.redisId, accessedServices),
								columns: {
									redisId: true,
									name: true,
									applicationStatus: true,
								},
							},
							compose: {
								where: buildServiceFilter(compose.composeId, accessedServices),
								columns: {
									composeId: true,
									name: true,
									composeStatus: true,
								},
								with: {
									domains: {
										columns: {
											host: true,
											https: true,
										},
									},
								},
							},
						},
						columns: {
							environmentId: true,
							isDefault: true,
							name: true,
						},
					},
					projectTags: {
						with: {
							tag: true,
						},
					},
				},
				orderBy: desc(projects.createdAt),
			});
		}

		return await db.query.projects.findMany({
			with: {
				environments: {
					with: {
						applications: {
							columns: {
								applicationId: true,
								name: true,
								applicationStatus: true,
							},
							with: {
								domains: {
									columns: {
										host: true,
										https: true,
									},
								},
							},
						},
						mariadb: {
							columns: {
								mariadbId: true,
								name: true,
							},
						},
						mongo: {
							columns: {
								mongoId: true,
								name: true,
							},
						},
						mysql: {
							columns: {
								mysqlId: true,
								name: true,
							},
						},
						postgres: {
							columns: {
								postgresId: true,
								name: true,
							},
						},
						redis: {
							columns: {
								redisId: true,
								name: true,
							},
						},
						compose: {
							columns: {
								composeId: true,
								name: true,
								composeStatus: true,
							},
							with: {
								domains: {
									columns: {
										host: true,
										https: true,
									},
								},
							},
						},
						libsql: {
							columns: {
								libsqlId: true,
								name: true,
							},
						},
					},
					columns: {
						name: true,
						environmentId: true,
						isDefault: true,
					},
				},
				projectTags: {
					with: {
						tag: true,
					},
				},
			},
			where: eq(projects.organizationId, ctx.session.activeOrganizationId),
			orderBy: desc(projects.createdAt),
		});
	}),

	allForPermissions: withPermission("member", "update").query(
		async ({ ctx }) => {
			return await db.query.projects.findMany({
				where: eq(projects.organizationId, ctx.session.activeOrganizationId),
				orderBy: desc(projects.createdAt),
				columns: {
					projectId: true,
					name: true,
				},
				with: {
					environments: {
						columns: {
							environmentId: true,
							name: true,
							isDefault: true,
						},
						with: {
							applications: {
								columns: {
									applicationId: true,
									appName: true,
									name: true,
									createdAt: true,
									applicationStatus: true,
									description: true,
									serverId: true,
								},
							},
							mariadb: {
								columns: {
									mariadbId: true,
									appName: true,
									name: true,
									createdAt: true,
									applicationStatus: true,
									description: true,
									serverId: true,
								},
							},
							postgres: {
								columns: {
									postgresId: true,
									appName: true,
									name: true,
									createdAt: true,
									applicationStatus: true,
									description: true,
									serverId: true,
								},
							},
							mysql: {
								columns: {
									mysqlId: true,
									appName: true,
									name: true,
									createdAt: true,
									applicationStatus: true,
									description: true,
									serverId: true,
								},
							},
							mongo: {
								columns: {
									mongoId: true,
									appName: true,
									name: true,
									createdAt: true,
									applicationStatus: true,
									description: true,
									serverId: true,
								},
							},
							redis: {
								columns: {
									redisId: true,
									appName: true,
									name: true,
									createdAt: true,
									applicationStatus: true,
									description: true,
									serverId: true,
								},
							},
							compose: {
								columns: {
									composeId: true,
									appName: true,
									name: true,
									createdAt: true,
									composeStatus: true,
									description: true,
									serverId: true,
								},
							},
							libsql: {
								columns: {
									libsqlId: true,
									appName: true,
									name: true,
									createdAt: true,
									applicationStatus: true,
									description: true,
									serverId: true,
								},
							},
						},
					},
				},
			});
		},
	),

	homeStats: protectedProcedure.query(async ({ ctx }) => {
		const isPrivileged = ctx.user.role === "owner" || ctx.user.role === "admin";

		let accessedProjects: string[] = [];
		let accessedEnvironments: string[] = [];
		let accessedServices: string[] = [];

		if (!isPrivileged) {
			const member = await findMemberByUserId(
				ctx.user.id,
				ctx.session.activeOrganizationId,
			);
			accessedProjects = member.accessedProjects;
			accessedEnvironments = member.accessedEnvironments;
			accessedServices = member.accessedServices;

			if (accessedProjects.length === 0) {
				return {
					projects: 0,
					environments: 0,
					applications: 0,
					compose: 0,
					databases: 0,
					services: 0,
					status: { running: 0, error: 0, idle: 0 },
				};
			}
		}

		const projectIdFilter = isPrivileged
			? eq(projects.organizationId, ctx.session.activeOrganizationId)
			: and(
					sql`${projects.projectId} IN (${sql.join(
						accessedProjects.map((id) => sql`${id}`),
						sql`, `,
					)})`,
					eq(projects.organizationId, ctx.session.activeOrganizationId),
				);

		const environmentFilter = isPrivileged
			? undefined
			: accessedEnvironments.length === 0
				? sql`false`
				: sql`${environments.environmentId} IN (${sql.join(
						accessedEnvironments.map((envId) => sql`${envId}`),
						sql`, `,
					)})`;

		const applyFilter = (col: AnyPgColumn) =>
			isPrivileged ? undefined : buildServiceFilter(col, accessedServices);

		const rows = await db.query.projects.findMany({
			where: projectIdFilter,
			columns: { projectId: true },
			with: {
				environments: {
					where: environmentFilter,
					columns: { environmentId: true },
					with: {
						applications: {
							where: applyFilter(applications.applicationId),
							columns: { applicationStatus: true },
						},
						compose: {
							where: applyFilter(compose.composeId),
							columns: { composeStatus: true },
						},
						libsql: {
							where: applyFilter(libsql.libsqlId),
							columns: { applicationStatus: true },
						},
						mariadb: {
							where: applyFilter(mariadb.mariadbId),
							columns: { applicationStatus: true },
						},
						mongo: {
							where: applyFilter(mongo.mongoId),
							columns: { applicationStatus: true },
						},
						mysql: {
							where: applyFilter(mysql.mysqlId),
							columns: { applicationStatus: true },
						},
						postgres: {
							where: applyFilter(postgres.postgresId),
							columns: { applicationStatus: true },
						},
						redis: {
							where: applyFilter(redis.redisId),
							columns: { applicationStatus: true },
						},
					},
				},
			},
		});

		let applicationsCount = 0;
		let composeCount = 0;
		let databasesCount = 0;
		let environmentsCount = 0;
		const status = { running: 0, error: 0, idle: 0 };
		const bump = (s?: string | null) => {
			if (s === "done") status.running++;
			else if (s === "error") status.error++;
			else status.idle++;
		};

		for (const project of rows) {
			for (const env of project.environments) {
				environmentsCount++;
				applicationsCount += env.applications.length;
				composeCount += env.compose.length;
				databasesCount +=
					env.libsql.length +
					env.mariadb.length +
					env.mongo.length +
					env.mysql.length +
					env.postgres.length +
					env.redis.length;

				for (const a of env.applications) bump(a.applicationStatus);
				for (const c of env.compose) bump(c.composeStatus);
				for (const s of env.libsql) bump(s.applicationStatus);
				for (const s of env.mariadb) bump(s.applicationStatus);
				for (const s of env.mongo) bump(s.applicationStatus);
				for (const s of env.mysql) bump(s.applicationStatus);
				for (const s of env.postgres) bump(s.applicationStatus);
				for (const s of env.redis) bump(s.applicationStatus);
			}
		}

		return {
			projects: rows.length,
			environments: environmentsCount,
			applications: applicationsCount,
			compose: composeCount,
			databases: databasesCount,
			services: applicationsCount + composeCount + databasesCount,
			status,
		};
	}),

	onboardingStatus: protectedProcedure.query(async ({ ctx }) => {
		const projectCountRows = await db
			.select({ projectCount: sql<number>`count(*)::int` })
			.from(projects)
			.where(eq(projects.organizationId, ctx.session.activeOrganizationId));
		const projectCount = projectCountRows[0]?.projectCount ?? 0;

		const billingStatus = await getBillingStatus(ctx.user.ownerId);
		const currentUser = await findUserById(ctx.user.id);

		const isOwner = ctx.user.role === "owner";
		const billingGatePassed = IS_CLOUD ? !billingStatus.hasActiveAccess : true;
		const isFreshAccount = projectCount === 0 && billingGatePassed;
		const isMidOnboarding = IS_CLOUD && !!currentUser.onboardingStep;

		return {
			shouldShowOnboarding:
				isOwner &&
				!currentUser.onboardingCompletedAt &&
				(isFreshAccount || isMidOnboarding),
			onboardingStep: currentUser.onboardingStep,
			projectCount,
			requiresPlan: !(await hasPlanAccess(
				ctx.user.ownerId,
				ctx.session.activeOrganizationId,
			)),
			canManageBilling: isOwner || ctx.user.role === "admin",
			isOwner,
			...billingStatus,
		};
	}),

	saveOnboardingStep: protectedProcedure
		.input(z.object({ step: z.string().min(1).max(60) }))
		.mutation(async ({ ctx, input }) => {
			await updateUser(ctx.user.id, { onboardingStep: input.step });
			return { ok: true };
		}),

	completeOnboarding: protectedProcedure.mutation(async ({ ctx }) => {
		await updateUser(ctx.user.id, {
			onboardingCompletedAt: new Date(),
			onboardingStep: null,
		});
		return { ok: true };
	}),

	search: protectedProcedure
		.input(
			z.object({
				q: z.string().optional(),
				name: z.string().optional(),
				description: z.string().optional(),
				limit: z.number().min(1).max(100).default(20),
				offset: z.number().min(0).default(0),
			}),
		)
		.query(async ({ ctx, input }) => {
			const baseConditions = [
				eq(projects.organizationId, ctx.session.activeOrganizationId),
			];

			if (input.q?.trim()) {
				const term = `%${input.q.trim()}%`;
				baseConditions.push(
					or(
						ilike(projects.name, term),
						ilike(projects.description ?? "", term),
					)!,
				);
			}

			if (input.name?.trim()) {
				baseConditions.push(ilike(projects.name, `%${input.name.trim()}%`));
			}
			if (input.description?.trim()) {
				baseConditions.push(
					ilike(projects.description ?? "", `%${input.description.trim()}%`),
				);
			}

			if (ctx.user.role !== "owner" && ctx.user.role !== "admin") {
				const { accessedProjects } = await findMemberByUserId(
					ctx.user.id,
					ctx.session.activeOrganizationId,
				);
				if (accessedProjects.length === 0) return { items: [], total: 0 };
				baseConditions.push(
					sql`${projects.projectId} IN (${sql.join(
						accessedProjects.map((id) => sql`${id}`),
						sql`, `,
					)})`,
				);
			}

			const where = and(...baseConditions);

			const [items, countResult] = await Promise.all([
				db.query.projects.findMany({
					where,
					limit: input.limit,
					offset: input.offset,
					orderBy: desc(projects.createdAt),
					columns: {
						projectId: true,
						name: true,
						description: true,
						createdAt: true,
						organizationId: true,
						env: true,
					},
				}),
				db
					.select({ count: sql<number>`count(*)::int` })
					.from(projects)
					.where(where),
			]);

			return {
				items,
				total: countResult[0]?.count ?? 0,
			};
		}),

	remove: protectedProcedure
		.use(requireSensitiveVerification)
		.input(apiRemoveProject)
		.mutation(async ({ input, ctx }) => {
			try {
				const currentProject = await findProjectById(input.projectId);
				if (
					currentProject.organizationId !== ctx.session.activeOrganizationId
				) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not authorized to delete this project",
					});
				}
				await checkProjectAccess(ctx, "delete", input.projectId);
				const deletedProject = await deleteProject(input.projectId);

				await audit(ctx, {
					action: "delete",
					resourceType: "project",
					resourceId: currentProject.projectId,
					resourceName: currentProject.name,
				});
				return deletedProject;
			} catch (error) {
				throw error;
			}
		}),
	/**
	 * Generated-domain configuration for one project.
	 *
	 * Gated on `domain:read` (the resource this configuration actually drives —
	 * there is no `project:read` verb; members have `project: []`) plus a
	 * row-level `assertProjectInOrganization`, so a foreign `projectId` is
	 * UNAUTHORIZED before anything is read. The resolved base is returned from
	 * here rather than from a bare "what is the effective wildcard" procedure so
	 * it is never reachable without a permission + org check.
	 */
	getWildcardDomainConfig: withPermission("domain", "read")
		.input(apiFindOneProject)
		.query(async ({ input, ctx }) => {
			await assertProjectInOrganization(
				input.projectId,
				ctx.session.activeOrganizationId,
			);

			const config = await findProjectWildcardConfig(input.projectId);
			const effective = await resolveGeneratedDomainBase({
				projectId: input.projectId,
			});

			return {
				projectId: input.projectId,
				wildcardDomain: config?.wildcardDomain ?? null,
				useOrganizationWildcard: config?.useOrganizationWildcard ?? true,
				organizationWildcardDomain:
					config?.organization?.wildcardDomain ?? null,
				effectiveBaseDomain: effective.baseDomain,
				effectiveSource: effective.source,
			};
		}),

	updateWildcardDomain: withPermission("domain", "create")
		.input(apiUpdateProjectWildcardDomain)
		.mutation(async ({ input, ctx }) => {
			await assertProjectInOrganization(
				input.projectId,
				ctx.session.activeOrganizationId,
			);

			// Same member allow-list gate `project.update` applies: owners/admins
			// may edit any project in the organization, members only the ones
			// they were granted.
			if (ctx.user.role !== "owner" && ctx.user.role !== "admin") {
				const { accessedProjects } = await findMemberByUserId(
					ctx.user.id,
					ctx.session.activeOrganizationId,
				);
				if (!accessedProjects.includes(input.projectId)) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You don't have access to this project",
					});
				}
			}

			const updates: {
				wildcardDomain?: string | null;
				useOrganizationWildcard?: boolean;
			} = {};

			if (input.wildcardDomain !== undefined) {
				const normalized = normalizeWildcardBaseDomain(input.wildcardDomain);
				if (normalized.error) {
					throw new TRPCError({
						code: "BAD_REQUEST",
						message: normalized.error,
					});
				}
				updates.wildcardDomain = normalized.base;
			}

			if (input.useOrganizationWildcard !== undefined) {
				updates.useOrganizationWildcard = input.useOrganizationWildcard;
			}

			if (Object.keys(updates).length > 0) {
				await updateProjectById(input.projectId, updates);
			}

			await audit(ctx, {
				action: "update",
				resourceType: "project",
				resourceId: input.projectId,
				resourceName: "wildcard-domain",
				metadata: updates,
			});

			const effective = await resolveGeneratedDomainBase({
				projectId: input.projectId,
			});
			const config = await findProjectWildcardConfig(input.projectId);

			return {
				projectId: input.projectId,
				wildcardDomain: config?.wildcardDomain ?? null,
				useOrganizationWildcard: config?.useOrganizationWildcard ?? true,
				organizationWildcardDomain:
					config?.organization?.wildcardDomain ?? null,
				effectiveBaseDomain: effective.baseDomain,
				effectiveSource: effective.source,
			};
		}),

	update: protectedProcedure
		.input(apiUpdateProject)
		.mutation(async ({ input, ctx }) => {
			try {
				const currentProject = await findProjectById(input.projectId);
				if (
					currentProject.organizationId !== ctx.session.activeOrganizationId
				) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not authorized to update this project",
					});
				}

				if (ctx.user.role !== "owner" && ctx.user.role !== "admin") {
					const { accessedProjects } = await findMemberByUserId(
						ctx.user.id,
						ctx.session.activeOrganizationId,
					);
					if (!accessedProjects.includes(input.projectId)) {
						throw new TRPCError({
							code: "UNAUTHORIZED",
							message: "You don't have access to this project",
						});
					}
				}

				if (input.env !== undefined) {
					await checkPermission(ctx, { projectEnvVars: ["write"] });
				}

				const project = await updateProjectById(input.projectId, {
					...input,
				});

				if (project) {
					await audit(ctx, {
						action: "update",
						resourceType: "project",
						resourceId: input.projectId,
						resourceName: project.name,
					});
				}
				return project;
			} catch (error) {
				throw error;
			}
		}),
	duplicate: protectedProcedure
		.input(
			z.object({
				sourceEnvironmentId: z.string(),
				name: z.string(),
				description: z.string().optional(),
				includeServices: z.boolean().default(true),
				selectedServices: z
					.array(
						z.object({
							id: z.string(),
							type: z.enum([
								"application",
								"compose",
								"libsql",
								"mariadb",
								"mongo",
								"mysql",
								"postgres",
								"redis",
							]),
						}),
					)
					.optional(),
				duplicateInSameProject: z.boolean().default(false),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			try {
				await checkProjectAccess(ctx, "create");

				const privilegedCaller = isPrivilegedVolumeRole(ctx.user.role);
				let skippedBindMounts = 0;
				const copyMounts = async (
					mounts: Awaited<ReturnType<typeof findMountsByApplicationId>>,
					serviceId: string,
					serviceType: ServiceType,
				) => {
					for (const mount of mounts) {
						if (mount.type === "bind" && !privilegedCaller) continue;
						const { mountId, ...rest } = mount;
						await createMount({ ...rest, serviceId, serviceType });
					}
				};

				// Every service to clone must belong to the caller's organization,
				// whichever project it is copied into: its row, mounts and domains
				// are copied verbatim. Checked before anything is created.
				if (input.includeServices) {
					for (const selected of input.selectedServices ?? []) {
						await assertServiceInOrganization(
							selected.id,
							ctx.session.activeOrganizationId,
						);
						await checkServicePermissionAndAccess(ctx, selected.id, {
							service: ["read"],
						});
						// The copy keeps the bind mounts of the source. They are an owner and
						// admin capability: a member's copy gets none, and an owner or admin's
						// copy keeps only what the bind mount policy allows. Decided here, so
						// a refusal leaves no project or service behind.
						const binds = (
							await findMountsByApplicationId(selected.id, selected.type)
						).filter((mount) => mount.type === "bind");
						if (!privilegedCaller) {
							skippedBindMounts += binds.length;
						} else {
							for (const bind of binds) {
								if (!bind.hostPath) continue;
								await assertBindMountAllowed(ctx, {
									serviceType: selected.type,
									serviceId: selected.id,
									hostPath: bind.hostPath,
									withPermissions: hasPermissionSettings(bind),
								});
							}
						}
						// The copy keeps the registry, git provider and SSH key ids of the
						// source row: one of another organization is refused, not copied.
						if (selected.type === "application") {
							const source = await findApplicationById(selected.id);
							await assertServiceCopyReferencesInOrganization(
								source,
								ctx.session.activeOrganizationId,
							);
							await assertCanCopyServiceGitProviders(source, ctx.session);
						} else if (selected.type === "compose") {
							const source = await findComposeById(selected.id);
							await assertServiceCopyReferencesInOrganization(
								source,
								ctx.session.activeOrganizationId,
							);
							await assertCanCopyServiceGitProviders(source, ctx.session);
						}
					}
				}

				const sourceEnvironment = input.duplicateInSameProject
					? await findEnvironmentById(input.sourceEnvironmentId)
					: null;

				if (
					input.duplicateInSameProject &&
					sourceEnvironment?.project.organizationId !==
						ctx.session.activeOrganizationId
				) {
					throw new TRPCError({
						code: "UNAUTHORIZED",
						message: "You are not authorized to access this project",
					});
				}

				if (
					input.duplicateInSameProject &&
					sourceEnvironment &&
					ctx.user.role !== "owner" &&
					ctx.user.role !== "admin"
				) {
					const { accessedProjects } = await findMemberByUserId(
						ctx.user.id,
						ctx.session.activeOrganizationId,
					);
					if (!accessedProjects.includes(sourceEnvironment.project.projectId)) {
						throw new TRPCError({
							code: "UNAUTHORIZED",
							message: "You don't have access to this project",
						});
					}
				}

				const targetProject = input.duplicateInSameProject
					? sourceEnvironment
					: await createProject(
							{
								name: input.name,
								description: input.description,
								env: sourceEnvironment?.project.env,
							},
							ctx.session.activeOrganizationId,
						).then((value) => value.environment);

				if (input.includeServices) {
					const servicesToDuplicate = input.selectedServices || [];
					const restriction = await getDomainRestriction(ctx);
					const copyLabels = (labels: Record<string, string> | null) =>
						restriction ? stripTraefikLabels(labels) : labels;

					const duplicateService = async (id: string, type: string) => {
						switch (type) {
							case "application": {
								const {
									applicationId,
									domains,
									security,
									ports,
									registry,
									redirects,
									previewDeployments,
									mounts,
									appName,
									refreshToken,
									...application
								} = await findApplicationById(id);
								const newAppName = appName.substring(
									0,
									appName.lastIndexOf("-"),
								);

								application.labelsSwarm = copyLabels(application.labelsSwarm);
								// Existing preview deployments are copied even when previews are off.
								const previewsBlocked =
									!!restriction &&
									!!previewViolation(restriction, {
										active: true,
										wildcard: application.previewWildcard,
										https: application.previewHttps,
										path: application.previewPath,
									});
								if (previewsBlocked) {
									application.isPreviewDeploymentsActive = false;
								}
								const newApplication = await createApplication({
									...application,
									// A copy has no GitHub Actions connection (T-13879).
									sourceType: copiedSourceType(
										"application",
										application.sourceType,
									),
									appName: newAppName,
									name: input.duplicateInSameProject
										? `${application.name} (copy)`
										: application.name,
									environmentId: targetProject?.environmentId || "",
								});

								for (const domain of domains) {
									if (!isDomainAllowed(restriction, domain)) continue;
									const { domainId, ...rest } = domain;
									await createDomain({
										...rest,
										applicationId: newApplication.applicationId,
										domainType: "application",
									});
								}

								for (const port of ports) {
									const { portId, ...rest } = port;
									await createPort({
										...rest,
										applicationId: newApplication.applicationId,
									});
								}

								await copyMounts(
									mounts,
									newApplication.applicationId,
									"application",
								);

								for (const redirect of redirects) {
									const { redirectId, ...rest } = redirect;
									await createRedirect({
										...rest,
										applicationId: newApplication.applicationId,
									});
								}

								for (const secure of security) {
									const { securityId, ...rest } = secure;
									await createSecurity({
										...rest,
										applicationId: newApplication.applicationId,
									});
								}

								for (const previewDeployment of previewsBlocked
									? []
									: previewDeployments) {
									const { previewDeploymentId, ...rest } = previewDeployment;
									await createPreviewDeployment({
										...rest,
										applicationId: newApplication.applicationId,
										composeId: undefined,
										domainId: undefined,
									});
								}

								break;
							}
							case "compose": {
								const {
									composeId,
									mounts,
									domains,
									appName,
									refreshToken,
									// Not copied: the health check URL points at the original
									// service, and a copy starts with every guardrail off.
									deployGuardrails: _deployGuardrails,
									// Not copied either: a copy opts into rolling replace itself.
									rollingReplace: _rollingReplace,
									...compose
								} = await findComposeById(id);

								const newAppName = appName.substring(
									0,
									appName.lastIndexOf("-"),
								);

								const newCompose = await createCompose({
									...compose,
									// A copy has no GitHub Actions connection (T-13879).
									sourceType: copiedSourceType("compose", compose.sourceType),
									appName: newAppName,
									name: input.duplicateInSameProject
										? `${compose.name} (copy)`
										: compose.name,
									environmentId: targetProject?.environmentId || "",
								});

								await copyMounts(mounts, newCompose.composeId, "compose");

								for (const domain of domains) {
									if (!isDomainAllowed(restriction, domain)) continue;
									const { domainId, ...rest } = domain;
									await createDomain({
										...rest,
										composeId: newCompose.composeId,
										domainType: "compose",
									});
								}

								break;
							}
							case "libsql": {
								const { libsqlId, mounts, appName, ...libsql } =
									await findLibsqlById(id);

								const newAppName = appName.substring(
									0,
									appName.lastIndexOf("-"),
								);

								libsql.labelsSwarm = copyLabels(libsql.labelsSwarm);
								const newLibsql = await createLibsql({
									...libsql,
									appName: newAppName,
									name: input.duplicateInSameProject
										? `${libsql.name} (copy)`
										: libsql.name,
									environmentId: targetProject?.environmentId || "",
								});

								await copyMounts(mounts, newLibsql.libsqlId, "libsql");

								break;
							}
							case "mariadb": {
								const { mariadbId, mounts, backups, appName, ...mariadb } =
									await findMariadbById(id);

								const newAppName = appName.substring(
									0,
									appName.lastIndexOf("-"),
								);

								mariadb.labelsSwarm = copyLabels(mariadb.labelsSwarm);
								const newMariadb = await createMariadb({
									...mariadb,
									appName: newAppName,
									name: input.duplicateInSameProject
										? `${mariadb.name} (copy)`
										: mariadb.name,
									environmentId: targetProject?.environmentId || "",
								});

								await copyMounts(mounts, newMariadb.mariadbId, "mariadb");

								for (const backup of backups) {
									const { backupId, appName: _appName, ...rest } = backup;
									await createBackup({
										...rest,
										mariadbId: newMariadb.mariadbId,
									});
								}
								break;
							}
							case "mongo": {
								const { mongoId, mounts, backups, appName, ...mongo } =
									await findMongoById(id);

								const newAppName = appName.substring(
									0,
									appName.lastIndexOf("-"),
								);

								mongo.labelsSwarm = copyLabels(mongo.labelsSwarm);
								const newMongo = await createMongo({
									...mongo,
									appName: newAppName,
									name: input.duplicateInSameProject
										? `${mongo.name} (copy)`
										: mongo.name,
									environmentId: targetProject?.environmentId || "",
								});

								await copyMounts(mounts, newMongo.mongoId, "mongo");

								for (const backup of backups) {
									const { backupId, appName: _appName, ...rest } = backup;
									await createBackup({
										...rest,
										mongoId: newMongo.mongoId,
									});
								}
								break;
							}
							case "mysql": {
								const { mysqlId, mounts, backups, appName, ...mysql } =
									await findMySqlById(id);

								const newAppName = appName.substring(
									0,
									appName.lastIndexOf("-"),
								);

								mysql.labelsSwarm = copyLabels(mysql.labelsSwarm);
								const newMysql = await createMysql({
									...mysql,
									appName: newAppName,
									name: input.duplicateInSameProject
										? `${mysql.name} (copy)`
										: mysql.name,
									environmentId: targetProject?.environmentId || "",
								});

								await copyMounts(mounts, newMysql.mysqlId, "mysql");

								for (const backup of backups) {
									const { backupId, appName: _appName, ...rest } = backup;
									await createBackup({
										...rest,
										mysqlId: newMysql.mysqlId,
									});
								}
								break;
							}
							case "postgres": {
								const { postgresId, mounts, backups, appName, ...postgres } =
									await findPostgresById(id);

								const newAppName = appName.substring(
									0,
									appName.lastIndexOf("-"),
								);

								postgres.labelsSwarm = copyLabels(postgres.labelsSwarm);
								const newPostgres = await createPostgres({
									...postgres,
									appName: newAppName,
									name: input.duplicateInSameProject
										? `${postgres.name} (copy)`
										: postgres.name,
									environmentId: targetProject?.environmentId || "",
								});

								await copyMounts(mounts, newPostgres.postgresId, "postgres");

								for (const backup of backups) {
									const { backupId, ...rest } = backup;
									await createBackup({
										...rest,
										postgresId: newPostgres.postgresId,
									});
								}
								break;
							}
							case "redis": {
								const { redisId, mounts, appName, ...redis } =
									await findRedisById(id);

								const newAppName = appName.substring(
									0,
									appName.lastIndexOf("-"),
								);

								redis.labelsSwarm = copyLabels(redis.labelsSwarm);
								const newRedis = await createRedis({
									...redis,
									appName: newAppName,
									name: input.duplicateInSameProject
										? `${redis.name} (copy)`
										: redis.name,
									environmentId: targetProject?.environmentId || "",
								});

								await copyMounts(mounts, newRedis.redisId, "redis");

								break;
							}
						}
					};

					for (const service of servicesToDuplicate) {
						await duplicateService(service.id, service.type);
					}
				}

				// `targetProject` is the environment of the project that was just
				// created in the active organization on this branch, so the id is
				// always present; the guard keeps the historical "do nothing when
				// there is no id" behaviour instead of handing the empty string to
				// the now fail-closed allow-list writer.
				if (!input.duplicateInSameProject && targetProject?.projectId) {
					await addNewProject(ctx, targetProject.projectId);
				}

				await audit(ctx, {
					action: "create",
					resourceType: "project",
					resourceId: targetProject?.projectId || "",
					resourceName: input.name,
					metadata: {
						duplicatedFrom: input.sourceEnvironmentId,
						skippedBindMounts,
					},
				});
				// A member's copy has no bind mounts: say how many were left out.
				return {
					...(targetProject as NonNullable<typeof targetProject>),
					skippedBindMounts,
				};
			} catch (error) {
				throw new TRPCError({
					code: "BAD_REQUEST",
					message: `Error duplicating the project: ${error instanceof Error ? error.message : error}`,
					cause: error,
				});
			}
		}),
});

function buildServiceFilter(
	fieldName: AnyPgColumn,
	accessedServices: string[],
) {
	return accessedServices.length === 0
		? sql`false`
		: sql`${fieldName} IN (${sql.join(
				accessedServices.map((serviceId) => sql`${serviceId}`),
				sql`, `,
			)})`;
}
