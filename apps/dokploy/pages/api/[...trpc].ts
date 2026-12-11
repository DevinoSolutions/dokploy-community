import {
	emitAuditEvent,
	OPENAPI_MAX_JSON_BODY_SIZE,
	OPENAPI_MAX_UPLOAD_SIZE,
	requestAuditFields,
	validateRequestDetailed,
} from "@dokploy/server";
import { createOpenApiNextHandler } from "@dokploy/trpc-openapi";
import type { NextApiRequest, NextApiResponse } from "next";
import { appRouter } from "@/server/api/root";
import { respondApiKeyRateLimited } from "@/server/api/api-key-rate-limit";
import { createTRPCContextFromAuth } from "@/server/api/trpc";

// Rejected here, these requests never reach the tRPC audit middleware.
const auditRejected = (
	req: NextApiRequest,
	status: number,
	actor?: {
		session?: Parameters<typeof requestAuditFields>[1];
		user?: Parameters<typeof requestAuditFields>[2];
	},
) =>
	emitAuditEvent({
		source: "http",
		path: (req.url || "").split("?")[0],
		type: req.method,
		ok: false,
		errorCode: String(status),
		...requestAuditFields(req, actor?.session, actor?.user),
		...(!actor?.session && req.headers["x-api-key"]
			? { authMethod: "apiKey" as const }
			: {}),
	});

const handler = async (req: NextApiRequest, res: NextApiResponse) => {
	// The one and only authentication of this request: the context below is
	// built from this result. Verifying again inside createContext would spend
	// a second rate-limit unit of the API key per request.
	const validation = await validateRequestDetailed(req);

	if ("rateLimited" in validation) {
		auditRejected(req, 429);
		respondApiKeyRateLimited(req, res, validation);
		return;
	}

	const { session, user } = validation;

	if (!user || !session) {
		// Only rejected credentials; anonymous scans would flood the stream.
		if (req.headers["x-api-key"] || req.headers.cookie) auditRejected(req, 401);
		res.status(401).json({ message: "Unauthorized" });
		return;
	}

	// getMultipartBody doesn't accept maxBodySize, so we cap it here instead.
	const contentLength = Number(req.headers["content-length"]);
	const isMultipart = req.headers["content-type"]?.startsWith(
		"multipart/form-data",
	);

	if (isMultipart && !Number.isFinite(contentLength)) {
		auditRejected(req, 411, validation);
		res.status(411).json({ message: "Content-Length required" });
		return;
	}

	const limit = isMultipart
		? OPENAPI_MAX_UPLOAD_SIZE
		: OPENAPI_MAX_JSON_BODY_SIZE;

	if (Number.isFinite(contentLength) && contentLength > limit) {
		auditRejected(req, 413, validation);
		res.status(413).json({ message: "Payload too large" });
		return;
	}

	// @ts-ignore
	return createOpenApiNextHandler({
		router: appRouter,
		createContext: ({
			req,
			res,
		}: {
			req: NextApiRequest;
			res: NextApiResponse;
		}) =>
			createTRPCContextFromAuth(
				{ req, res, info: undefined as never },
				validation,
			),
		maxBodySize: OPENAPI_MAX_JSON_BODY_SIZE,
		onError:
			process.env.NODE_ENV === "development"
				? ({ path, error }: { path: string | undefined; error: Error }) => {
						console.error(
							`❌ OpenAPI failed on ${path ?? "<no-path>"}: ${error.message}`,
						);
					}
				: undefined,
	})(req, res);
};

export default handler;

export const config = {
	api: {
		bodyParser: false,
	},
};
