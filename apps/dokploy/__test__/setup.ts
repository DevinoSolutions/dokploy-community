import { vi } from "vitest";

/**
 * Mock the DB module so tests that import from @dokploy/server (barrel)
 * never open a real TCP connection to PostgreSQL (e.g. in CI where no DB runs).
 * Without this, loading the server barrel pulls in lib/auth and db, which
 * connect to localhost:5432 and cause ECONNREFUSED.
 */
vi.mock("@dokploy/server/db", () => {
	const chain = () => chain;
	chain.set = () => chain;
	chain.where = () => chain;
	chain.values = () => chain;
	chain.returning = () => Promise.resolve([{}]);
	chain.from = () => chain;
	chain.innerJoin = () => chain;
	chain.then = (resolve: (value: unknown) => void) => {
		resolve([]);
	};

	const tableMock = {
		findFirst: vi.fn(() => Promise.resolve(undefined)),
		findMany: vi.fn(() => Promise.resolve([])),
		insert: vi.fn(() => Promise.resolve([{}])),
		update: vi.fn(() => chain),
		delete: vi.fn(() => chain),
	};

	return {
		db: {
			// Raw SQL escape hatch (used by e.g. the service -> organization
			// resolver in `checkServicePermissionAndAccess`). Defaults to "no
			// rows"; tests that need a hit override it per case.
			execute: vi.fn(() => Promise.resolve([] as unknown[])),
			select: vi.fn(() => chain),
			insert: vi.fn(() => ({
				values: () => ({ returning: () => Promise.resolve([{}]) }),
			})),
			update: vi.fn(() => chain),
			delete: vi.fn(() => chain),
			query: new Proxy({} as Record<string, typeof tableMock>, {
				get: () => tableMock,
			}),
		},
		dbUrl: "postgres://mock:mock@localhost:5432/mock",
	};
});

/**
 * Deploys re-check that the registry, git provider and SSH key a service points
 * at belong to its organization (T-6902). The mocked database above has no such
 * rows, so every deploy test would be refused; the check itself is covered in
 * fk-org-checks/deploy-references.test.ts, which imports the real function.
 */
vi.mock(
	"@dokploy/server/services/service-reference-scope",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@dokploy/server/services/service-reference-scope")
		>()),
		assertDeployReferencesInOrganization: vi.fn(async () => undefined),
	}),
);

/**
 * Upstream's identity re-verification for sensitive actions (#6110) reads the
 * caller's session row. The mocked database above has none, so every gated
 * procedure would refuse; the decision itself is covered in
 * sensitive-action/sensitive-action.test.ts, which unmocks this module.
 */
vi.mock(
	"@dokploy/server/services/sensitive-action",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@dokploy/server/services/sensitive-action")
		>()),
		isSensitiveActionAllowed: vi.fn(async () => true),
	}),
);
