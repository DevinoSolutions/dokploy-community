import { db } from "@dokploy/server/db";
import {
	applications,
	compose,
	type VaultRedeployStateRow,
	vaultRedeployState,
} from "@dokploy/server/db/schema";
import { redactSecrets } from "@dokploy/server/utils/process/redactSecrets";
import {
	type EnvBearingEntity,
	resolveVaultRefValues,
	type VaultRef,
	vaultRefKey,
	vaultScopeOf,
} from "@dokploy/server/utils/vault";
import { getVaultResolutionMessage } from "@dokploy/server/utils/vault/errors";
import {
	collectServiceVaultRefs,
	decideVaultRedeploy,
	vaultFingerprint,
	vaultRefsDigest,
} from "@dokploy/server/utils/vault/fingerprint";
import { eq, sql } from "drizzle-orm";

/**
 * "Redeploy when a vault secret changes" (docs/vault-redeploy-on-change.md).
 *
 * A deploy resolves `${{vault.*}}` references once, so a secret rotated in the
 * vault reaches a running service only on its next deploy. For a service with
 * `vaultRedeployOnChange` on, a periodic check resolves its references, takes
 * ONE fingerprint of the values and queues a normal deploy when it differs from
 * the fingerprint of the running deployment. Rules:
 *
 * - A check that cannot resolve (provider down, token revoked, secret gone)
 *   never deploys. The redacted error is logged and kept for the service's
 *   General tab until a check succeeds.
 * - At most one redeploy is queued per fingerprint: a redeploy that fails is
 *   not queued again until the values change again (or a deploy succeeds).
 * - The running fingerprint is recorded by the deploys themselves: taken when
 *   the deployment row is created, before the build resolves the values, and
 *   promoted when that deployment ends `done`. Taking it before the build means
 *   a race can only cause one extra redeploy, never a missed one.
 *
 * Values are never logged, stored or returned; only the combined fingerprint
 * is stored (encrypted at rest) and only "changed yes/no" and times leave the
 * server.
 */

export type VaultRedeployServiceKind = "application" | "compose";

/** The env-bearing fields a check reads, plus what the queue needs. */
export type VaultRedeployCandidate = EnvBearingEntity & {
	serviceId: string;
	appName: string;
	serverId: string | null;
	/** applicationStatus / composeStatus. */
	status: string | null;
};

export const VAULT_REDEPLOY_TITLE = "Vault secret changed";
export const VAULT_REDEPLOY_DESCRIPTION =
	"Redeploy when a vault secret changes: a value behind this service's ${{vault.*}} references changed since the running deployment.";

const LOG_PREFIX = "[vault-redeploy]";

const serviceColumn = (kind: VaultRedeployServiceKind) =>
	kind === "application"
		? vaultRedeployState.applicationId
		: vaultRedeployState.composeId;

const serviceKey = (kind: VaultRedeployServiceKind, serviceId: string) =>
	kind === "application"
		? { applicationId: serviceId }
		: { composeId: serviceId };

const describe = (
	kind: VaultRedeployServiceKind,
	appName: string,
	id: string,
) => `${kind} ${appName} (${id})`;

export const findVaultRedeployState = async (
	kind: VaultRedeployServiceKind,
	serviceId: string,
): Promise<VaultRedeployStateRow | undefined> => {
	const [row] = await db
		.select()
		.from(vaultRedeployState)
		.where(eq(serviceColumn(kind), serviceId))
		.limit(1);
	return row;
};

export type VaultRedeployStateValues = Partial<
	Omit<
		typeof vaultRedeployState.$inferInsert,
		"vaultRedeployStateId" | "applicationId" | "composeId"
	>
>;

/** Creates the row of a service, or updates it. */
const upsertVaultRedeployState = async (
	kind: VaultRedeployServiceKind,
	serviceId: string,
	values: VaultRedeployStateValues,
) => {
	await db
		.insert(vaultRedeployState)
		.values({ ...serviceKey(kind, serviceId), ...values })
		.onConflictDoUpdate({ target: serviceColumn(kind), set: values });
};

/** Where the bookkeeping lives; the database outside tests. */
export type VaultRedeployStore = {
	find: (
		kind: VaultRedeployServiceKind,
		serviceId: string,
	) => Promise<VaultRedeployStateRow | undefined>;
	upsert: (
		kind: VaultRedeployServiceKind,
		serviceId: string,
		values: VaultRedeployStateValues,
	) => Promise<void>;
	/** The deployment ended `done`: its pending state becomes the applied one. */
	promote: (deploymentId: string, at: Date) => Promise<void>;
};

const promoteInDb = async (deploymentId: string, at: Date) => {
	await db
		.update(vaultRedeployState)
		.set({
			appliedFingerprint: sql`${vaultRedeployState.pendingFingerprint}`,
			appliedRefsDigest: sql`${vaultRedeployState.pendingRefsDigest}`,
			appliedAt: at,
			pendingFingerprint: null,
			pendingRefsDigest: null,
			pendingDeploymentId: null,
			queuedFingerprint: null,
			queuedAt: null,
		})
		.where(eq(vaultRedeployState.pendingDeploymentId, deploymentId));
};

const dbStore: VaultRedeployStore = {
	find: (kind, serviceId) => findVaultRedeployState(kind, serviceId),
	upsert: upsertVaultRedeployState,
	promote: promoteInDb,
};

/**
 * Forgets what was recorded for a service. Called when its setting is switched,
 * so the next check takes a fresh baseline instead of comparing with a deploy
 * that ran while the setting was off.
 */
export const resetVaultRedeployState = async (
	kind: VaultRedeployServiceKind,
	serviceId: string,
) => {
	await db.delete(vaultRedeployState).where(eq(serviceColumn(kind), serviceId));
};

/** Fingerprint of the values behind `refs` (resolved in `resolved`). */
const fingerprintOf = (refs: VaultRef[], resolved: Map<string, string>) =>
	vaultFingerprint(refs, (ref) => {
		const value = resolved.get(vaultRefKey(ref));
		if (value === undefined) {
			// resolveVaultRefValues throws for a missing value, so this is a bug.
			throw new Error(
				`Vault reference ${ref.provider}.${ref.ref} was not resolved`,
			);
		}
		return value;
	});

/** The redacted message of a failed resolution, safe to log and to show. */
const resolutionErrorMessage = (error: unknown) =>
	redactSecrets(
		getVaultResolutionMessage(error) ??
			(error instanceof Error ? error.message : String(error)),
	);

/**
 * Deploy hook: takes the fingerprint of the values the deployment is about to
 * resolve, for a service with the setting on. Never throws: a failure here
 * must not fail the deploy (which reports its own vault errors).
 */
export const noteDeployVaultFingerprint = async (
	kind: VaultRedeployServiceKind,
	entity: EnvBearingEntity & {
		vaultRedeployOnChange?: boolean | null;
		appName: string;
	},
	serviceId: string,
	deploymentId: string,
	store: VaultRedeployStore = dbStore,
) => {
	if (!entity.vaultRedeployOnChange) return;
	try {
		const { reaching } = collectServiceVaultRefs(entity);
		// A deploy that resolves no reference still records what it runs: "no
		// vault values". Its promotion then replaces the applied state of an
		// earlier deploy that had references, so a reference added back later
		// without a deploy reads as "refs-changed" (an env edit waiting for a
		// deploy), never as a rotation of the old applied values. Not a cleared
		// row: that would make the next check take the saved env as a baseline.
		const resolved =
			reaching.length === 0
				? new Map<string, string>()
				: await resolveVaultRefValues(reaching, vaultScopeOf(entity));
		await store.upsert(kind, serviceId, {
			pendingFingerprint: fingerprintOf(reaching, resolved),
			pendingRefsDigest: vaultRefsDigest(reaching),
			pendingDeploymentId: deploymentId,
		});
	} catch (error) {
		console.error(
			`${LOG_PREFIX} could not take the vault fingerprint of deployment ${deploymentId} of ${describe(kind, entity.appName, serviceId)}: ${resolutionErrorMessage(error)}`,
		);
	}
};

/**
 * Deploy hook: the deployment ended `done`, so the values it resolved are the
 * ones running now. Never throws.
 */
export const promoteVaultFingerprint = async (
	deploymentId: string,
	store: VaultRedeployStore = dbStore,
) => {
	try {
		await store.promote(deploymentId, new Date());
	} catch (error) {
		console.error(
			`${LOG_PREFIX} could not record the vault fingerprint of deployment ${deploymentId}`,
			error instanceof Error ? error.message : String(error),
		);
	}
};

export type VaultRedeployCheckOutcome =
	| "no-references"
	| "not-deployed"
	/** The setting was switched off (or the service deleted) while the pass ran: nothing recorded. */
	| "switched-off"
	| "busy"
	| "error"
	| "baseline"
	| "unchanged"
	| "refs-changed"
	| "already-queued"
	| "queued";

export type VaultRedeployDeps = {
	/** True while a deploy of the service is waiting or running (it records its own fingerprint). */
	hasDeployInFlight: (
		kind: VaultRedeployServiceKind,
		candidate: VaultRedeployCandidate,
	) => Promise<boolean>;
	/** Queues a normal deploy of the service through the deploy queue. */
	enqueueRedeploy: (
		kind: VaultRedeployServiceKind,
		candidate: VaultRedeployCandidate,
	) => Promise<void>;
	/**
	 * The service's status and setting as they are now (undefined: deleted).
	 * Read again right before a redeploy is queued, because the candidate is a
	 * snapshot taken at the start of the pass, and each check before it can wait
	 * on a provider. Defaults to the database.
	 */
	readServiceNow?: (
		kind: VaultRedeployServiceKind,
		serviceId: string,
	) => Promise<VaultRedeployServiceNow | undefined>;
	now?: () => Date;
	store?: VaultRedeployStore;
};

export type VaultRedeployServiceNow = {
	/** applicationStatus / composeStatus. */
	status: string | null;
	vaultRedeployOnChange: boolean;
};

const readServiceNowFromDb = async (
	kind: VaultRedeployServiceKind,
	serviceId: string,
): Promise<VaultRedeployServiceNow | undefined> => {
	if (kind === "application") {
		const app = await db.query.applications.findFirst({
			where: eq(applications.applicationId, serviceId),
			columns: { applicationStatus: true, vaultRedeployOnChange: true },
		});
		return app
			? {
					status: app.applicationStatus,
					vaultRedeployOnChange: app.vaultRedeployOnChange,
				}
			: undefined;
	}
	const stack = await db.query.compose.findFirst({
		where: eq(compose.composeId, serviceId),
		columns: { composeStatus: true, vaultRedeployOnChange: true },
	});
	return stack
		? {
				status: stack.composeStatus,
				vaultRedeployOnChange: stack.vaultRedeployOnChange,
			}
		: undefined;
};

/** Never deployed, or stopped (idle): a check never starts a service. */
const isNotDeployed = (status: string | null) =>
	status === "idle" || status === null;

/**
 * One check of one service. Resolves every reference its deploy would resolve,
 * fingerprints the ones that reach it and acts on `decideVaultRedeploy`.
 * Throws only when its own bookkeeping cannot be written.
 */
export const checkServiceVaultRedeploy = async (
	kind: VaultRedeployServiceKind,
	candidate: VaultRedeployCandidate,
	deps: VaultRedeployDeps,
): Promise<VaultRedeployCheckOutcome> => {
	const now = deps.now?.() ?? new Date();
	const store = deps.store ?? dbStore;
	const label = describe(kind, candidate.appName, candidate.serviceId);
	const record = (
		outcome: VaultRedeployCheckOutcome,
		values: VaultRedeployStateValues = {},
	) =>
		store.upsert(kind, candidate.serviceId, {
			lastCheckAt: now,
			lastCheckOutcome: outcome,
			...values,
		});

	const { resolved: allRefs, reaching } = collectServiceVaultRefs(candidate);
	if (reaching.length === 0) {
		await record("no-references", {
			lastCheckError: null,
			lastCheckErrorAt: null,
		});
		return "no-references";
	}
	if (isNotDeployed(candidate.status)) {
		await record("not-deployed");
		return "not-deployed";
	}
	// A deploy in flight records the values it resolves; compare after it.
	if (
		candidate.status === "running" ||
		(await deps.hasDeployInFlight(kind, candidate))
	) {
		await record("busy");
		return "busy";
	}

	let values: Map<string, string>;
	try {
		// The next check comes by itself in minutes, and the services are checked
		// one after the other: never wait here for a provider that is away.
		values = await resolveVaultRefValues(allRefs, vaultScopeOf(candidate), {
			waitForOutage: false,
		});
	} catch (error) {
		const message = resolutionErrorMessage(error);
		console.error(
			`${LOG_PREFIX} ${label}: vault references could not be resolved, the running service is left alone: ${message}`,
		);
		await record("error", { lastCheckError: message, lastCheckErrorAt: now });
		return "error";
	}

	const current = {
		fingerprint: fingerprintOf(reaching, values),
		refsDigest: vaultRefsDigest(reaching),
	};
	const state = await store.find(kind, candidate.serviceId);
	const decision = decideVaultRedeploy(state, current);
	const clearError = { lastCheckError: null, lastCheckErrorAt: null };

	switch (decision) {
		case "baseline":
			await record("baseline", {
				...clearError,
				appliedFingerprint: current.fingerprint,
				appliedRefsDigest: current.refsDigest,
				appliedAt: now,
			});
			return "baseline";
		case "unchanged":
			// Back on the running values: a redeploy queued for other values is
			// history, so the same change later queues again.
			await record("unchanged", {
				...clearError,
				queuedFingerprint: null,
				queuedAt: null,
			});
			return "unchanged";
		case "refs-changed":
			console.log(
				`${LOG_PREFIX} ${label}: its env names other vault references than the running deployment; not redeploying an env edit that waits for a deploy`,
			);
			await record("refs-changed", clearError);
			return "refs-changed";
		case "already-queued":
			await record("already-queued", clearError);
			return "already-queued";
		case "deploy": {
			// The candidate is the pass's snapshot: the service may have been
			// stopped, started or switched off since. Decide on what it is now.
			const serviceNow = await (deps.readServiceNow ?? readServiceNowFromDb)(
				kind,
				candidate.serviceId,
			);
			if (!serviceNow?.vaultRedeployOnChange) {
				// Switching resets the row; writing to it now would bring it back.
				return "switched-off";
			}
			if (isNotDeployed(serviceNow.status)) {
				await record("not-deployed", clearError);
				return "not-deployed";
			}
			if (
				serviceNow.status === "running" ||
				(await deps.hasDeployInFlight(kind, candidate))
			) {
				await record("busy", clearError);
				return "busy";
			}
			// Marked before the enqueue: if Dokploy stops in between, the change is
			// not queued twice. A failed enqueue takes the mark back.
			await record("queued", {
				...clearError,
				queuedFingerprint: current.fingerprint,
				queuedAt: now,
			});
			try {
				await deps.enqueueRedeploy(kind, candidate);
			} catch (error) {
				await record("error", {
					queuedFingerprint: null,
					queuedAt: null,
					lastCheckError: `Could not queue the redeploy: ${redactSecrets(error instanceof Error ? error.message : String(error))}`,
					lastCheckErrorAt: now,
				});
				throw error;
			}
			console.log(
				`${LOG_PREFIX} ${label}: a vault value it uses changed; queued "${VAULT_REDEPLOY_TITLE}"`,
			);
			return "queued";
		}
	}
};

const candidateColumns = {
	env: true,
	appName: true,
	serverId: true,
} as const;

const environmentWith = {
	columns: { environmentId: true, env: true },
	with: {
		project: { columns: { projectId: true, env: true, organizationId: true } },
	},
} as const;

/** Every application and compose service with the setting on. */
export const findVaultRedeployCandidates = async (): Promise<
	{ kind: VaultRedeployServiceKind; candidate: VaultRedeployCandidate }[]
> => {
	const [apps, stacks] = await Promise.all([
		db.query.applications.findMany({
			where: eq(applications.vaultRedeployOnChange, true),
			columns: {
				...candidateColumns,
				applicationId: true,
				buildArgs: true,
				buildSecrets: true,
				applicationStatus: true,
			},
			with: { environment: environmentWith },
		}),
		db.query.compose.findMany({
			where: eq(compose.vaultRedeployOnChange, true),
			columns: { ...candidateColumns, composeId: true, composeStatus: true },
			with: { environment: environmentWith },
		}),
	]);
	return [
		...apps.map((app) => ({
			kind: "application" as const,
			candidate: {
				...app,
				serviceId: app.applicationId,
				status: app.applicationStatus,
			},
		})),
		...stacks.map((stack) => ({
			kind: "compose" as const,
			candidate: {
				...stack,
				serviceId: stack.composeId,
				status: stack.composeStatus,
			},
		})),
	];
};

/**
 * One pass over every service with the setting on, one after the other (one
 * resolution per service, so a slow provider slows the pass, not the server).
 * A failure on one service is logged and the pass goes on.
 */
export const runVaultRedeployCycle = async (deps: VaultRedeployDeps) => {
	const outcomes: Partial<Record<VaultRedeployCheckOutcome, number>> = {};
	for (const { kind, candidate } of await findVaultRedeployCandidates()) {
		try {
			const outcome = await checkServiceVaultRedeploy(kind, candidate, deps);
			outcomes[outcome] = (outcomes[outcome] ?? 0) + 1;
		} catch (error) {
			console.error(
				`${LOG_PREFIX} check of ${describe(kind, candidate.appName, candidate.serviceId)} failed`,
				error instanceof Error ? error.message : String(error),
			);
		}
	}
	return outcomes;
};

export type VaultRedeployStatus = {
	enabled: boolean;
	/** Whether the service's env (or the shared env it uses) has a ${{vault.*}} reference. */
	hasVaultReferences: boolean;
	lastCheckAt: Date | null;
	lastCheckOutcome: string | null;
	/** Whether the last check saw other values than the running deployment's (null: nothing to compare yet). */
	changed: boolean | null;
	lastCheckError: string | null;
	lastCheckErrorAt: Date | null;
	/** When a redeploy was last queued for a change (cleared once a deploy runs the new values). */
	queuedAt: Date | null;
	/** When the running values were recorded. */
	appliedAt: Date | null;
};

/** What the service's General tab shows. No fingerprint leaves the server. */
export const getVaultRedeployStatus = async (
	kind: VaultRedeployServiceKind,
	entity: EnvBearingEntity & { vaultRedeployOnChange?: boolean | null },
	serviceId: string,
): Promise<VaultRedeployStatus> => {
	const state = await findVaultRedeployState(kind, serviceId);
	const outcome = state?.lastCheckOutcome ?? null;
	return {
		enabled: Boolean(entity.vaultRedeployOnChange),
		hasVaultReferences: collectServiceVaultRefs(entity).reaching.length > 0,
		lastCheckAt: state?.lastCheckAt ?? null,
		lastCheckOutcome: outcome,
		changed:
			outcome === "unchanged" || outcome === "baseline"
				? false
				: outcome === "queued" ||
						outcome === "already-queued" ||
						outcome === "refs-changed"
					? true
					: null,
		lastCheckError: state?.lastCheckError ?? null,
		lastCheckErrorAt: state?.lastCheckErrorAt ?? null,
		queuedAt: state?.queuedAt ?? null,
		appliedAt: state?.appliedAt ?? null,
	};
};
