// A deploy's reads wait out a short outage of Resync. Real local HTTP servers
// and Node's own fetch, like vault-resync-network.test.ts: a refused, dropped
// or half-sent answer only looks right when it really happens.
import { once } from "node:events";
import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { resyncClient } from "@dokploy/server/utils/vault/resync";
import { outageTiming } from "@dokploy/server/utils/vault/resync-outage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const TOKEN = "s.resync-server-token-do-not-print";
const VALUE = "postgres://the-value-do-not-print";

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

const servers: Server[] = [];
const listen = async (handle: Handler, port = 0) => {
	const server = createServer(handle);
	server.listen(port, "127.0.0.1");
	await once(server, "listening");
	servers.push(server);
	return (server.address() as AddressInfo).port;
};
const stop = async (server: Server | undefined) => {
	server?.closeAllConnections();
	await new Promise((resolve) => server?.close(resolve));
};

const answer =
	(status: number, type: string, body: string): Handler =>
	(_req, res) => {
		res.writeHead(status, { "content-type": type });
		res.end(body);
	};
const JSON_TYPE = "application/json";

const engine: Handler = (req, res) => {
	const body = req.url?.endsWith("/lookup-self")
		? {
				data: {
					policies: ["p-p4n6t0c2z8r5-prod-m"],
					namespace_path: "o-k3v9w2m8q1x7/",
					expire_time: "2099-12-31T12:00:00Z",
				},
			}
		: { data: { data: { A: VALUE } } };
	answer(200, JSON_TYPE, JSON.stringify(body))(req, res);
};

const drop: Handler = (req) => {
	req.socket.destroy();
};
const breakOff: Handler = (_req, res) => {
	res.writeHead(200, { "content-type": JSON_TYPE, "content-length": "500" });
	res.write('{"data":');
	setTimeout(() => res.destroy(), 5);
};
// What a real Traefik 3.6.7 without a route answered, byte for byte.
const proxy404 = answer(
	404,
	"text/plain; charset=utf-8",
	"404 page not found\n",
);
const sealed = answer(503, JSON_TYPE, '{"errors":["Vault is sealed"]}');

/** In front of the engine; answers `down` while `isDown` says so. */
const front = async (
	down: Handler,
	isDown: (req: IncomingMessage) => boolean,
) => {
	const seen = { down: 0, urls: [] as string[] };
	const port = await listen((req, res) => {
		seen.urls.push(req.url ?? "");
		if (isDown(req)) {
			seen.down++;
			down(req, res);
			return;
		}
		engine(req, res);
	});
	return { port, seen };
};
const forRequests = (n: number) => {
	let left = n;
	return () => left-- > 0;
};

const configFor = (port: number) => ({
	providerType: "resync" as const,
	url: `http://127.0.0.1:${port}`,
	organizationId: "k3v9w2m8q1x7",
	projectId: "p4n6t0c2z8r5",
	token: TOKEN,
});
const errorOf = async (promise: Promise<unknown> | undefined) => {
	try {
		await promise;
	} catch (error) {
		return error as Error;
	}
	throw new Error("expected the promise to reject");
};

const real = { ...outageTiming };
beforeEach(() => {
	// A hundred times shorter.
	outageTiming.waitMs = 600;
	outageTiming.pausesMs = [10, 20, 40, 80];
});
afterEach(async () => {
	Object.assign(outageTiming, real);
	await Promise.all(servers.splice(0).map(stop));
});

const OUTAGES: [string, Handler, string][] = [
	["502", answer(502, "text/plain", "Bad Gateway"), "status 502"],
	["503", answer(503, "text/html", "<html></html>"), "status 503"],
	["504", answer(504, "text/plain", "Gateway Timeout"), "status 504"],
	["421", answer(421, "text/plain", "Misdirected Request"), "status 421"],
	...[520, 521, 522, 523, 524, 530].map((status): [string, Handler, string] => [
		`Cloudflare's ${status}`,
		answer(status, "text/html", "<html>error</html>"),
		`status ${status}`,
	]),
	["the proxy's 404", proxy404, "status 404 from the proxy in front of it"],
	["a sealed engine", sealed, "status 503, the engine is sealed"],
	["a dropped connection", drop, "the connection was dropped"],
	["an answer that breaks off", breakOff, "the connection was dropped"],
];

describe("a deploy while Resync is away", () => {
	it.each(OUTAGES)("waits out %s", async (_name, down) => {
		outageTiming.waitMs = 10_000;
		const { port, seen } = await front(down, forRequests(3));

		const values = await resyncClient.getSecrets(configFor(port), ["prod:A"]);

		expect(values).toEqual({ "prod:A": VALUE });
		expect(seen.down).toBe(3);
	});

	it("waits out ten seconds of refused connections, at the real pace", async () => {
		Object.assign(outageTiming, real);
		const port = await listen(engine);
		await stop(servers.pop());
		const startedAt = Date.now();
		const back = setTimeout(() => void listen(engine, port), 10_000);

		const values = await resyncClient.getSecrets(configFor(port), ["prod:A"]);
		clearTimeout(back);

		expect(values).toEqual({ "prod:A": VALUE });
		expect(Date.now() - startedAt).toBeGreaterThanOrEqual(10_000);
		expect(Date.now() - startedAt).toBeLessThan(30_000);
	}, 40_000);

	it.each(OUTAGES)(
		"gives up on %s with a clear error",
		async (_n, down, says) => {
			const { port } = await front(down, () => true);
			const startedAt = Date.now();

			const error = await errorOf(
				resyncClient.getSecrets(configFor(port), ["prod:A"]),
			);

			expect(error.message).toBe(
				`Resync: 127.0.0.1:${port} did not answer for about a minute (last try: ${says}). Deploy again in a few minutes`,
			);
			expect(Date.now() - startedAt).toBeLessThan(3_000);
		},
	);

	it("waits once for many entries read together, and returns all or nothing", async () => {
		const { port } = await front(
			answer(502, "text/plain", ""),
			(req) => req.url?.endsWith("/data/prod/web") ?? false,
		);
		const startedAt = Date.now();

		const error = await errorOf(
			resyncClient.getSecrets(configFor(port), ["prod:A", "prod/web:A"]),
		);

		expect(error.message).toContain("did not answer for about a minute");
		expect(error.message).not.toContain(VALUE);
		expect(error.message).not.toContain(TOKEN);
		expect(Date.now() - startedAt).toBeLessThan(3_000);
	});
});

describe("what is never waited for", () => {
	it.each([
		["401", 401, JSON_TYPE, '{"errors":["unauthorized"]}'],
		["403", 403, JSON_TYPE, '{"errors":["permission denied"]}'],
		["the engine's 404", 404, JSON_TYPE, '{"errors":[]}'],
		["a page's 404", 404, "text/html", "<html>404 page not found</html>"],
		["Cloudflare's 525, a certificate", 525, "text/html", "<html></html>"],
		["500", 500, JSON_TYPE, '{"errors":["internal error"]}'],
		["429", 429, JSON_TYPE, '{"errors":["rate limit"]}'],
		[
			"a locked organization",
			503,
			JSON_TYPE,
			'{"errors":["API access to this namespace has been locked by an administrator"]}',
		],
	])("%s stands at once", async (_name, status, type, body) => {
		const token = await front(answer(status, type, body), () => true);
		const read = await front(
			answer(status, type, body),
			(req) => !req.url?.endsWith("/lookup-self"),
		);

		const tokenError = await errorOf(
			resyncClient.getSecrets(configFor(token.port), ["prod:A"]),
		);
		const readError = await errorOf(
			resyncClient.getSecrets(configFor(read.port), ["prod:A"]),
		);

		expect(tokenError.message).toContain(
			`Resync: token validation failed (status ${status})`,
		);
		expect(readError.message).toContain(
			`Resync: failed to read secret at "prod/app" (status ${status})`,
		);
		expect(token.seen.urls).toHaveLength(1);
		expect(read.seen.urls).toHaveLength(2);
	});

	it("a person testing the provider, and a check that runs again by itself", async () => {
		const { port, seen } = await front(
			answer(502, "text/plain", ""),
			() => true,
		);
		const config = configFor(port);

		for (const call of [
			() => resyncClient.testConnection(config),
			() => resyncClient.listSecretNames?.(config),
			() =>
				resyncClient.getSecrets(config, ["prod:A"], { waitForOutage: false }),
		]) {
			const error = await errorOf(call());
			expect(error.message).toBe(
				"Resync: token validation failed (status 502)",
			);
		}
		expect(seen.urls).toHaveLength(3);
	});
});
