import type http from "node:http";
import {
	docker,
	execAsync,
	findServerById,
	getHostSystemStats,
	getLastAdvancedStatsFile,
	getMonitoringAppName,
	getRemoteSystemStats,
	IS_CLOUD,
	LOCAL_SERVER_ID,
	recordAdvancedStats,
	recordRemoteDiskStats,
	validateRequest,
} from "@dokploy/server";
import { hasPermission } from "@dokploy/server/services/permission";
import { quote } from "shell-quote";
import { WebSocketServer } from "ws";
import {
	canAccessDockerOverWss,
	canReadHostStatsOverWss,
	hasComposeProjectPrefix,
	isHostStatsBucketName,
	isServiceContainerName,
} from "./authorize";
import {
	findServiceAppName,
	isOtherServiceAppName,
} from "./container-ownership";
import { onGuardedConnection, toCloseReason } from "./guard";
import { hasPlanOverWss } from "./plan";
import { isValidMonitoringAppName } from "./utils";

// serverIds are nanoid-generated (alphanumeric + `_` and `-`). Reject anything
// else at the WS boundary so user input cannot reach filesystem paths or SSH
// lookups in unexpected forms.
const SERVER_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

const escapeRegExp = (value: string) =>
	value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

type AppType = "application" | "stack" | "docker-compose";

// Swarm task names are "<service>.<slot>.<taskId>"; the manager's local
// `docker ps` only sees containers scheduled on this host, so a task running
// on another node looks identical to a stopped one. `docker service ps` is
// swarm-aggregated and answers from the manager regardless of which node the
// task landed on, so we use it here to tell the two cases apart.
const findRemoteSwarmNode = async (
	appName: string,
	appType: AppType,
): Promise<string | null> => {
	if (appType === "docker-compose") {
		return null;
	}

	// `docker service ps --format {{.Name}}` only prints "<service>.<slot>",
	// never the taskId, so we match on the task ID instead — the last segment
	// of the stack task name — rather than trying to reconstruct the full name.
	const [serviceName, taskId] =
		appType === "stack"
			? [appName.split(".").slice(0, -2).join("."), appName.split(".").pop()]
			: [appName, null];

	if (!serviceName) {
		return null;
	}

	try {
		const { stdout } = await execAsync(
			`docker service ps ${quote([serviceName])} --filter "desired-state=running" --no-trunc --format '{"ID":"{{.ID}}","Node":"{{.Node}}","CurrentState":"{{.CurrentState}}"}'`,
		);

		for (const line of stdout.trim().split("\n")) {
			if (!line) continue;
			const task = JSON.parse(line);
			const isMatch = taskId ? task.ID === taskId : true;
			if (isMatch && task.CurrentState?.startsWith("Running")) {
				return task.Node;
			}
		}
	} catch {
		// Not a swarm service (or the swarm CLI isn't available) — fall back to "not running".
	}

	return null;
};

export const setupDockerStatsMonitoringSocketServer = (
	server: http.Server<typeof http.IncomingMessage, typeof http.ServerResponse>,
) => {
	const wssTerm = new WebSocketServer({
		noServer: true,
		path: "/listen-docker-stats-monitoring",
	});

	server.on("upgrade", (req, socket, head) => {
		const { pathname } = new URL(req.url || "", `http://${req.headers.host}`);

		if (pathname === "/_next/webpack-hmr") {
			return;
		}
		if (pathname === "/listen-docker-stats-monitoring") {
			wssTerm.handleUpgrade(req, socket, head, function done(ws) {
				wssTerm.emit("connection", ws, req);
			});
		}
	});

	onGuardedConnection(wssTerm, "docker-stats", async (ws, req) => {
		const url = new URL(req.url || "", `http://${req.headers.host}`);

		if (IS_CLOUD) {
			ws.send("This feature is not available in the cloud version.");
			ws.close();
			return;
		}
		const appName = url.searchParams.get("appName");
		const appType = (url.searchParams.get("appType") || "application") as
			| "application"
			| "stack"
			| "docker-compose";
		const serverIdParam = url.searchParams.get("serverId");
		const serviceId = url.searchParams.get("serviceId");
		const { user, session } = await validateRequest(req);
		if (!(await hasPlanOverWss(user, session))) {
			ws.close(4003, "Subscribe to a plan to use Dokploy");
			return;
		}

		if (!appName) {
			ws.close(4000, "appName no provided");
			return;
		}

		// appName names a directory under MONITORING_PATH and reaches the stats
		// files raw, so it is checked on every request, scoped or not.
		if (!isValidMonitoringAppName(appName)) {
			ws.close(4000, "Invalid appName");
			return;
		}

		if (!user || !session) {
			ws.close();
			return;
		}

		if (
			!(await canAccessDockerOverWss(user, session, serverIdParam, serviceId))
		) {
			ws.close(4003, "Not authorized");
			return;
		}

		// Service access only covers that service's containers, so pin the
		// request to them instead of trusting appName.
		const serviceAppName = serviceId
			? await findServiceAppName(serviceId)
			: null;
		if (
			serviceId &&
			(!serviceAppName ||
				!isServiceContainerName(appName, appType, serviceAppName))
		) {
			ws.close(4003, "Not authorized");
			return;
		}

		// Compose container names are free-form and stats are recorded under the
		// name, so a name that is a host bucket, or another service's appName (or
		// extends it), would write into that bucket's stats history.
		if (
			serviceId &&
			serviceAppName &&
			appType === "docker-compose" &&
			(isHostStatsBucketName(appName, serviceAppName) ||
				(await isOtherServiceAppName(
					appName,
					serviceId,
					hasComposeProjectPrefix(appName, serviceAppName)
						? serviceAppName
						: undefined,
				)))
		) {
			ws.close(4003, "Not authorized");
			return;
		}

		// Resolve the optional remote serverId. We do this up-front so authz and
		// path-traversal checks run before any SSH or filesystem work.
		let resolvedServerId: string | null = null;
		if (serverIdParam && serverIdParam !== LOCAL_SERVER_ID) {
			if (!SERVER_ID_PATTERN.test(serverIdParam)) {
				ws.close(4400, "Invalid serverId");
				return;
			}

			const activeOrganizationId = (
				session as typeof session & { activeOrganizationId?: string }
			).activeOrganizationId;
			if (!activeOrganizationId) {
				ws.close(4403, "forbidden");
				return;
			}

			try {
				const remoteServer = await findServerById(serverIdParam);
				if (remoteServer.organizationId !== activeOrganizationId) {
					ws.close(4403, "forbidden");
					return;
				}
				const canRead = await hasPermission(
					{
						user: { id: user.id },
						session: { activeOrganizationId },
					},
					{ monitoring: ["read"] },
				);
				if (!canRead) {
					ws.close(4403, "forbidden");
					return;
				}
				// Use the canonical DB-resolved serverId, not the raw query param.
				resolvedServerId = remoteServer.serverId;
			} catch {
				ws.close(4403, "forbidden");
				return;
			}
		}

		// Without a service the stats are the host's: its own, or any container
		// on it by name. They serve every organization of the instance, so only
		// the one that owns it reads them; a service is pinned above.
		if (
			!(await canReadHostStatsOverWss(session, resolvedServerId, serviceId))
		) {
			ws.close(4403, "forbidden");
			return;
		}

		// `inFlight` guards against overlapping ticks. The tick body awaits SSH
		// (`getRemoteSystemStats`) which can take longer than the 1300ms interval,
		// and `updateStatsFile` does non-atomic read-modify-write on shared JSON
		// files; overlapping invocations would race on those writes (lost samples,
		// possible JSON corruption). If a tick is still running we skip this one.
		let inFlight = false;

		if (ws.readyState !== ws.OPEN) {
			return;
		}

		let intervalId: ReturnType<typeof setInterval> | null = null;
		intervalId = setInterval(async () => {
			// Also stop polling for a socket that is closing before its close
			// event arrives (upstream #5011).
			if (inFlight || ws.readyState !== ws.OPEN) return;
			inFlight = true;
			try {
				// Special case: when monitoring "dokploy" (the host system rather than a
				// container). If serverId is provided and not "local", fetch the host stats
				// from that remote server over SSH; otherwise read local host stats.
				if (appName === "dokploy" && !serviceId) {
					if (resolvedServerId) {
						const recordedAppName = getMonitoringAppName(resolvedServerId);
						const { container, disk } =
							await getRemoteSystemStats(resolvedServerId);
						await recordAdvancedStats(container, recordedAppName);
						await recordRemoteDiskStats(
							recordedAppName,
							disk.diskTotal,
							disk.diskUsed,
						);
						const data = await getLastAdvancedStatsFile(recordedAppName);
						ws.send(JSON.stringify({ data }));
					} else {
						const stat = await getHostSystemStats();
						await recordAdvancedStats(stat, "dokploy");
						const data = await getLastAdvancedStatsFile("dokploy");
						ws.send(JSON.stringify({ data }));
					}
					return;
				}

				const filter = {
					status: ["running"],
					...(appType === "application" && {
						label: [`com.docker.swarm.service.name=${appName}`],
					}),
					...(appType === "stack" && {
						label: [
							`com.docker.swarm.task.name=${appName}`,
							...(serviceAppName
								? [`com.docker.stack.namespace=${serviceAppName}`]
								: []),
						],
					}),
					...(appType === "docker-compose" && {
						// Docker's name filter is a substring regex and container names
						// carry a leading slash, so anchor it to this name only.
						name: [`^/${escapeRegExp(appName)}$`],
						...(serviceAppName && {
							label: [`com.docker.compose.project=${serviceAppName}`],
						}),
					}),
				};

				const containers = await docker.listContainers({
					filters: JSON.stringify(filter),
				});

				const container = containers[0];
				if (!container || container?.State !== "running") {
					const remoteNode = await findRemoteSwarmNode(appName, appType);
					ws.close(
						4000,
						remoteNode
							? toCloseReason(
									`Container running on remote node "${remoteNode}"`,
								)
							: "Container not running",
					);
					return;
				}
				const { stdout, stderr } = await execAsync(
					`docker stats ${container.Id} --no-stream --format \'{"BlockIO":"{{.BlockIO}}","CPUPerc":"{{.CPUPerc}}","Container":"{{.Container}}","ID":"{{.ID}}","MemPerc":"{{.MemPerc}}","MemUsage":"{{.MemUsage}}","Name":"{{.Name}}","NetIO":"{{.NetIO}}"}\'`,
				);
				if (stderr) {
					console.error("Docker stats error:", stderr);
					return;
				}
				const stat = JSON.parse(stdout);

				const data = await recordAdvancedStats(stat, appName);

				ws.send(
					JSON.stringify({
						data,
					}),
				);
			} catch (error) {
				// Clear the interval BEFORE closing the socket so no further tick can
				// fire (and trigger a `ws.send` on an already-closed socket, or kick off
				// another SSH connection after we've decided to give up).
				if (intervalId !== null) {
					clearInterval(intervalId);
					intervalId = null;
				}
				ws.close(
					4000,
					toCloseReason(
						`Error: ${error instanceof Error ? error.message : String(error)}`,
					),
				);
			} finally {
				inFlight = false;
			}
		}, 1300);

		ws.on("close", () => {
			if (intervalId !== null) {
				clearInterval(intervalId);
				intervalId = null;
			}
		});
	});
};
