import { TRPCError } from "@trpc/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The global test setup stubs the verification check; this file drives the
// real one through a gated procedure (uptimely.remove, a fork router).
vi.unmock("@dokploy/server/services/sensitive-action");

type SessionRow = {
	activeOrganizationId: string;
	createdAt: Date;
	sensitiveVerifiedAt: Date | null;
	impersonatedBy: string | null;
};

const state = vi.hoisted(() => ({
	requireVerification: true,
	session: null as SessionRow | null,
	removeUptimely: vi.fn(async () => null),
}));

vi.mock("@dokploy/server/db", () => ({
	db: {
		query: {
			session: { findFirst: vi.fn(async () => state.session) },
			organization: {
				findFirst: vi.fn(async () => ({
					requireSensitiveActionVerification: state.requireVerification,
				})),
			},
		},
	},
}));

vi.mock("@dokploy/server", async (importOriginal) => ({
	...(await importOriginal<typeof import("@dokploy/server")>()),
	removeUptimely: state.removeUptimely,
}));

vi.mock("@/server/api/utils/audit", () => ({
	audit: vi.fn(async () => undefined),
}));

const { uptimelyRouter } = await import("@/server/api/routers/uptimely");

const minutesAgo = (minutes: number) =>
	new Date(Date.now() - minutes * 60 * 1000);

const caller = (headers: Record<string, string> = {}) =>
	uptimelyRouter.createCaller({
		session: { id: "session-1", activeOrganizationId: "org-1" },
		user: { id: "user-1", role: "owner" },
		req: { headers },
		res: {},
	} as never);

describe("requireSensitiveVerification on a gated procedure", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		state.requireVerification = true;
		state.session = {
			activeOrganizationId: "org-1",
			createdAt: minutesAgo(60),
			sensitiveVerifiedAt: null,
			impersonatedBy: null,
		};
	});

	it("refuses an unverified session when the organization requires verification", async () => {
		const error = await caller()
			.remove()
			.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(TRPCError);
		expect(error).toMatchObject({
			code: "FORBIDDEN",
			message: "SENSITIVE_VERIFICATION_REQUIRED",
		});
		expect(state.removeUptimely).not.toHaveBeenCalled();
	});

	it("lets the same session through once it has verified", async () => {
		state.session = { ...state.session!, sensitiveVerifiedAt: minutesAgo(1) };
		await expect(caller().remove()).resolves.toBe(true);
		expect(state.removeUptimely).toHaveBeenCalledWith("org-1");
	});

	it("lets an API-key caller through without a verified session", async () => {
		await expect(caller({ "x-api-key": "key" }).remove()).resolves.toBe(true);
		expect(state.removeUptimely).toHaveBeenCalledTimes(1);
	});

	it("lets an unverified session through when the organization does not require it", async () => {
		state.requireVerification = false;
		await expect(caller().remove()).resolves.toBe(true);
	});
});
