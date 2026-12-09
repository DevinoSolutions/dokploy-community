// The Resync client against real local HTTP servers and Node's own fetch:
// nothing here mocks fetch, because the failures these tests pin (a redirect
// carrying the token to another host, fetch quoting a header or a URL in its
// error) happen inside fetch itself.
import { once } from "node:events";
import {
	createServer,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { resyncClient } from "@dokploy/server/utils/vault/resync";
import { afterEach, describe, expect, it } from "vitest";

const TOKEN = "s.resync-server-token-do-not-print";
const PASSWORD = "hunter2-engine-password";

type Seen = { url: string; headers: IncomingMessage["headers"] };

const servers: Server[] = [];

const listen = async (
	handle: (req: IncomingMessage, res: ServerResponse) => void,
) => {
	const seen: Seen[] = [];
	const server = createServer((req, res) => {
		seen.push({ url: req.url ?? "", headers: req.headers });
		handle(req, res);
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	servers.push(server);
	const { port } = server.address() as AddressInfo;
	return { origin: `http://127.0.0.1:${port}`, port, seen };
};

afterEach(async () => {
	await Promise.all(
		servers
			.splice(0)
			.map((server) => new Promise((resolve) => server.close(resolve))),
	);
});

const json = (res: ServerResponse, body: unknown) => {
	res.writeHead(200, { "content-type": "application/json" });
	res.end(JSON.stringify(body));
};

const LOOKUP_SELF = {
	data: {
		policies: ["p-p4n6t0c2z8r5-prod-m"],
		namespace_path: "o-k3v9w2m8q1x7/",
		expire_time: "2099-12-31T12:00:00Z",
	},
};

// The other origin a redirect points at: it records every request and would
// answer as a willing engine, so a followed redirect would succeed.
const otherHost = () =>
	listen((req, res) =>
		req.url?.endsWith("/lookup-self")
			? json(res, LOOKUP_SELF)
			: json(res, { data: { data: { A: "1" }, keys: ["prod/"] } }),
	);

const configFor = (url: string) => ({
	providerType: "resync" as const,
	url,
	organizationId: "k3v9w2m8q1x7",
	projectId: "p4n6t0c2z8r5",
	token: TOKEN,
});

const errorOf = async (promise: Promise<unknown>) => {
	try {
		await promise;
	} catch (error) {
		return error as Error;
	}
	throw new Error("expected the promise to reject");
};

describe("resync client over real HTTP", () => {
	it.each([307, 308, 302])(
		"never follows a %d of a read or a listing to another origin",
		async (status) => {
			const other = await otherHost();
			// The engine accepts the token, then redirects every read and listing.
			const engine = await listen((req, res) => {
				if (req.url?.endsWith("/lookup-self")) {
					json(res, LOOKUP_SELF);
					return;
				}
				res.writeHead(status, { location: `${other.origin}${req.url}` });
				res.end();
			});
			const config = configFor(engine.origin);

			const read = await errorOf(resyncClient.getSecrets(config, ["prod:A"]));
			const listed = await resyncClient.listSecretNames?.(config);

			expect(read.message).toBe(
				`Resync: failed to read secret at "prod/app" (status ${status}): the engine answered with a redirect, and Dokploy never follows one with the token. Set the Engine URL to the address the engine itself serves`,
			);
			// The HashiCorp listing treats an error status as an empty folder.
			expect(listed).toEqual([]);
			expect(other.seen).toEqual([]);
			expect(engine.seen.map((s) => s.url)).toEqual([
				"/v1/auth/token/lookup-self",
				"/v1/p-p4n6t0c2z8r5/data/prod/app",
				"/v1/auth/token/lookup-self",
				"/v1/p-p4n6t0c2z8r5/metadata?list=true",
			]);
		},
	);

	it("never follows a redirect of lookup-self", async () => {
		const other = await otherHost();
		const engine = await listen((req, res) => {
			res.writeHead(307, { location: `${other.origin}${req.url}` });
			res.end();
		});
		const config = configFor(engine.origin);

		const test = await errorOf(resyncClient.testConnection(config));
		const read = await errorOf(resyncClient.getSecrets(config, ["prod:A"]));
		const list = await errorOf(
			resyncClient.listSecretNames?.(config) ?? Promise.resolve(),
		);

		for (const error of [test, read, list]) {
			expect(error.message).toContain(
				"Resync: token validation failed (status 307): the engine answered with a redirect",
			);
		}
		expect(other.seen).toEqual([]);
		expect(engine.seen).toHaveLength(3);
	});

	it.each([
		// fetch trims a trailing line break and sends the token; one inside it
		// is what makes Headers refuse the value and quote it.
		["a line break", `${TOKEN}\nX-Injected: 1`],
		["a carriage return", `${TOKEN}\rX-Injected: 1`],
		["a NUL", `${TOKEN}\0`],
	])(
		"keeps a token with %s out of the error fetch raises",
		async (_why, token) => {
			const engine = await listen((_req, res) => json(res, LOOKUP_SELF));
			const config = { ...configFor(engine.origin), token };

			for (const call of [
				() => resyncClient.testConnection(config),
				() => resyncClient.getSecrets(config, ["prod:A"]),
				() => resyncClient.listSecretNames?.(config) ?? Promise.resolve(),
			]) {
				const error = await errorOf(call());
				expect(error.message).toMatch(
					/^Resync: request to 127\.0\.0\.1:\d+ failed \(TypeError\)$/,
				);
				expect(error.message).not.toContain(TOKEN);
				expect(error.message).not.toContain("resync-server-token");
			}
			// fetch refused the header before sending anything.
			expect(engine.seen).toEqual([]);
		},
	);

	it("keeps the user and password of the Engine URL out of the error", async () => {
		const engine = await listen((_req, res) => json(res, LOOKUP_SELF));
		const config = configFor(
			`http://operator:${PASSWORD}@127.0.0.1:${engine.port}`,
		);

		for (const call of [
			() => resyncClient.testConnection(config),
			() => resyncClient.getSecrets(config, ["prod:A"]),
		]) {
			const error = await errorOf(call());
			expect(error.message).toBe(
				`Resync: request to 127.0.0.1:${engine.port} failed (TypeError)`,
			);
			expect(error.message).not.toContain(PASSWORD);
			expect(error.message).not.toContain("operator");
		}
		expect(engine.seen).toEqual([]);
	});

	it("names the cause's code when the engine cannot be reached", async () => {
		const engine = await listen((_req, res) => json(res, LOOKUP_SELF));
		const { port, origin } = engine;
		await new Promise((resolve) => servers.pop()?.close(resolve));

		const error = await errorOf(resyncClient.testConnection(configFor(origin)));

		expect(error.message).toBe(
			`Resync: request to 127.0.0.1:${port} failed (TypeError: ECONNREFUSED)`,
		);
	});
});
