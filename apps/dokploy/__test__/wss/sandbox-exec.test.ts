import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
	validateRequest: vi.fn(),
	findAccessibleSandbox: vi.fn(),
	execInSandbox: vi.fn(),
	checkPermission: vi.fn(),
	reportUnexpectedError: vi.fn(),
	servers: [] as unknown[],
}));

vi.mock("@dokploy/server", () => ({
	isAuditStreamEnabled: vi.fn(() => false),
	validateRequest: mocks.validateRequest,
	findAccessibleSandbox: mocks.findAccessibleSandbox,
	execInSandbox: mocks.execInSandbox,
	reportUnexpectedError: mocks.reportUnexpectedError,
	// Upstream's Cloud audit stream (#6123); off outside Dokploy Cloud.
	IS_CLOUD: false,
	emitAuditEvent: vi.fn(),
	redactAuditValue: (value: unknown) => value,
	requestAuditFields: () => ({}),
}));
// Upstream #6131 plan gate (Dokploy Cloud only): always open here.
vi.mock("@/server/wss/plan", () => ({
	hasPlanOverWss: vi.fn(async () => true),
}));
vi.mock("@dokploy/server/services/permission", () => ({
	checkPermission: mocks.checkPermission,
}));
vi.mock("@/server/db/schema", async () => {
	const { z } = await import("zod");
	return {
		apiExecSandbox: z.object({
			sandboxId: z.string(),
			cmd: z.string(),
			cwd: z.string().optional(),
			env: z.record(z.string(), z.string()).optional(),
			timeoutMs: z.number().optional(),
		}),
		SANDBOX_DEFAULTS: { execTimeoutMs: 1000 },
	};
});
// The server creates its own WebSocketServer; keep the instance to emit on.
vi.mock("ws", () => ({
	WebSocketServer: class extends EventEmitter {
		constructor() {
			super();
			mocks.servers.push(this);
		}
		handleUpgrade() {}
	},
}));

import { setupSandboxExecWebSocketServer } from "@/server/wss/sandbox-exec";

const fakeSocket = () =>
	Object.assign(new EventEmitter(), {
		OPEN: 1,
		readyState: 1,
		close: vi.fn(),
		send: vi.fn(),
	});

const connect = async (ws: ReturnType<typeof fakeSocket>) => {
	const wss = mocks.servers.at(-1) as EventEmitter;
	wss.emit("connection", ws, {
		url: "/sandbox-exec?sandboxId=sb1",
		headers: { host: "localhost" },
	});
	await new Promise((resolve) => setTimeout(resolve, 20));
};

let unhandled: unknown[];
const onUnhandled = (reason: unknown) => {
	unhandled.push(reason);
};
let errorSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
	vi.clearAllMocks();
	mocks.servers.length = 0;
	unhandled = [];
	process.on("unhandledRejection", onUnhandled);
	errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
	setupSandboxExecWebSocketServer({ on: vi.fn() } as never);
});

afterEach(() => {
	process.off("unhandledRejection", onUnhandled);
	errorSpy.mockRestore();
});

describe("sandbox-exec websocket", () => {
	it("closes the socket when the session lookup throws, with no unhandled rejection", async () => {
		mocks.validateRequest.mockRejectedValue(new Error("db down"));
		const ws = fakeSocket();
		await connect(ws);
		expect(ws.close).toHaveBeenCalledWith(1011, "Error: db down");
		expect(mocks.reportUnexpectedError).toHaveBeenCalledTimes(1);
		expect(unhandled).toEqual([]);
	});

	it("closes with 4003 when there is no session", async () => {
		mocks.validateRequest.mockResolvedValue({ user: null, session: null });
		const ws = fakeSocket();
		await connect(ws);
		expect(ws.close).toHaveBeenCalledWith(4003, "Not authorized");
	});

	it("sends ready for an authorized caller", async () => {
		mocks.validateRequest.mockResolvedValue({
			user: { id: "u1" },
			session: { activeOrganizationId: "org1" },
		});
		mocks.checkPermission.mockResolvedValue(undefined);
		mocks.findAccessibleSandbox.mockResolvedValue({ sandboxId: "sb1" });
		const ws = fakeSocket();
		await connect(ws);
		expect(ws.close).not.toHaveBeenCalled();
		expect(ws.send).toHaveBeenCalledWith(
			JSON.stringify({ type: "ready", sandboxId: "sb1" }),
		);
	});
});
