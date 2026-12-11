import {
	getMonitoringAppName,
	LOCAL_SERVER_ID,
} from "@dokploy/server/monitoring/constants";
import { formatMb } from "@dokploy/server/monitoring/units";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { api } from "@/utils/api";
import { ContainerResourceUsage } from "../../container-resource-usage/container-resource-usage";
import { DockerBlockChart } from "./docker-block-chart";
import { DockerCpuChart } from "./docker-cpu-chart";
import { DockerDiskChart } from "./docker-disk-chart";
import { DockerDiskUsageChart } from "./docker-disk-usage-chart";
import { DockerMemoryChart } from "./docker-memory-chart";
import { DockerNetworkChart } from "./docker-network-chart";

const defaultData = {
	cpu: {
		value: "0%",
		time: "",
	},
	memory: {
		value: {
			used: "0B",
			total: "0B",
		},
		time: "",
	},
	block: {
		value: {
			readMb: 0,
			writeMb: 0,
		},
		time: "",
	},
	network: {
		value: {
			inputMb: 0,
			outputMb: 0,
		},
		time: "",
	},
	disk: {
		value: { diskTotal: 0, diskUsage: 0, diskUsedPercentage: 0, diskFree: 0 },
		time: "",
	},
};

interface Props {
	appName: string;
	appType?: "application" | "stack" | "docker-compose";
	/**
	 * When set (and not `LOCAL_SERVER_ID`), the WebSocket appends
	 * `serverId=<id>` so the backend collects stats from that remote server.
	 * Only meaningful when `appName === "dokploy"` (host-level monitoring).
	 */
	serverId?: string;
	/**
	 * The Dokploy service this monitor was opened from. Lets the socket authorize
	 * a member by access to that service and pin the stats to its containers.
	 */
	serviceId?: string;
}

type MemorySize = number | string;
type MemoryUsageValue = {
	used: MemorySize;
	total: MemorySize;
	swap?: {
		used: MemorySize;
		total: MemorySize;
	};
};

export interface DockerStats {
	cpu: {
		value: string;
		time: string;
	};
	memory: {
		value: MemoryUsageValue;
		time: string;
	};
	block: {
		value: {
			readMb: number;
			writeMb: number;
		};
		time: string;
	};
	network: {
		value: {
			inputMb: number;
			outputMb: number;
		};
		time: string;
	};
	disk: {
		value: {
			diskTotal: number;
			diskUsage: number;
			diskUsedPercentage: number;
			diskFree: number;
		};

		time: string;
	};
}

export type DockerStatsJSON = {
	cpu: DockerStats["cpu"][];
	memory: DockerStats["memory"][];
	block: DockerStats["block"][];
	network: DockerStats["network"][];
	disk: DockerStats["disk"][];
};

export const convertMemoryToBytes = (
	memoryString: MemorySize | undefined,
): number => {
	if (typeof memoryString === "number") {
		return memoryString;
	}

	if (!memoryString || typeof memoryString !== "string") {
		return 0;
	}

	const value = Number.parseFloat(memoryString) || 0;
	const unit = memoryString.replace(/[0-9.]/g, "").trim();

	switch (unit) {
		case "KiB":
			return value * 1024;
		case "MiB":
			return value * 1024 * 1024;
		case "GiB":
			return value * 1024 * 1024 * 1024;
		case "TiB":
			return value * 1024 * 1024 * 1024 * 1024;
		default:
			return value;
	}
};

const getMemoryUsagePercentage = (
	used: MemorySize | undefined,
	total: MemorySize | undefined,
): number => {
	const totalBytes = convertMemoryToBytes(total);

	if (totalBytes <= 0) {
		return 0;
	}

	return Math.min((convertMemoryToBytes(used) / totalBytes) * 100, 100);
};

export const ContainerFreeMonitoring = ({
	appName,
	appType = "application",
	serverId,
	serviceId,
}: Props) => {
	// For host-level monitoring (`appName === "dokploy"`), redirect to the
	// remote bucket `dokploy-<serverId>` when a remote server is selected;
	// helper returns the local "dokploy" bucket for `LOCAL_SERVER_ID`/missing.
	// For container-level monitoring, `appName` stays as-is.
	const effectiveAppName =
		appName === "dokploy" ? getMonitoringAppName(serverId) : appName;
	const { data } = api.application.readAppMonitoring.useQuery(
		{ appName: effectiveAppName, serviceId },
		{
			refetchOnWindowFocus: false,
			// a refused name (not a service of the caller's) will not turn into data
			retry: false,
		},
	);
	const [accumulativeData, setAccumulativeData] = useState<DockerStatsJSON>({
		cpu: [],
		memory: [],
		block: [],
		network: [],
		disk: [],
	});
	const [currentData, setCurrentData] = useState<DockerStats>(defaultData);

	useEffect(() => {
		setCurrentData(defaultData);

		setAccumulativeData({
			cpu: [],
			memory: [],
			block: [],
			network: [],
			disk: [],
		});
	}, [appName, serverId]);

	useEffect(() => {
		if (!data) return;

		setCurrentData({
			cpu: data.cpu[data.cpu.length - 1] ?? currentData.cpu,
			memory: data.memory[data.memory.length - 1] ?? currentData.memory,
			block: data.block[data.block.length - 1] ?? currentData.block,
			network: data.network[data.network.length - 1] ?? currentData.network,
			disk: data.disk[data.disk.length - 1] ?? currentData.disk,
		});
		setAccumulativeData({
			block: data?.block || [],
			cpu: data?.cpu || [],
			disk: data?.disk || [],
			memory: data?.memory || [],
			network: data?.network || [],
		});
	}, [data]);

	useEffect(() => {
		if (!appName) return;

		const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
		const params = new URLSearchParams({ appName, appType });
		if (serverId && serverId !== LOCAL_SERVER_ID) {
			params.set("serverId", serverId);
		}
		if (serviceId) {
			params.set("serviceId", serviceId);
		}
		const wsUrl = `${protocol}//${window.location.host}/listen-docker-stats-monitoring?${params.toString()}`;
		const ws = new WebSocket(wsUrl);

		ws.onmessage = (e) => {
			const value = JSON.parse(e.data);
			if (!value) return;

			const data = {
				cpu: value.data.cpu ?? currentData.cpu,
				memory: value.data.memory ?? currentData.memory,
				block: value.data.block ?? currentData.block,
				disk: value.data.disk ?? currentData.disk,
				network: value.data.network ?? currentData.network,
			};

			setCurrentData(data);

			const MAX_DATA_POINTS = 300;
			setAccumulativeData((prevData) => ({
				cpu: [...prevData.cpu, data.cpu].slice(-MAX_DATA_POINTS),
				memory: [...prevData.memory, data.memory].slice(-MAX_DATA_POINTS),
				block: [...prevData.block, data.block].slice(-MAX_DATA_POINTS),
				network: [...prevData.network, data.network].slice(-MAX_DATA_POINTS),
				disk: [...prevData.disk, data.disk].slice(-MAX_DATA_POINTS),
			}));
		};

		ws.onclose = (e) => {
			if (e.reason) {
				toast.error(e.reason);
			}
		};

		return () => ws.close();
	}, [appName, appType, serverId, serviceId]);

	const memoryValue = currentData.memory.value;
	const swapValue = memoryValue.swap;
	const showSwapUsage = convertMemoryToBytes(swapValue?.total) > 0;

	return (
		<div className="rounded-xl bg-background flex flex-col gap-4">
			<header className="flex items-center justify-between">
				<div className="space-y-1">
					<h1 className="text-2xl font-semibold tracking-tight">Monitoring</h1>
					<p className="text-sm text-muted-foreground">
						Watch the usage of your server in the current app
					</p>
				</div>
			</header>

			{appName === "dokploy" && (
				<ContainerResourceUsage
					serverId={
						serverId && serverId !== LOCAL_SERVER_ID ? serverId : undefined
					}
				/>
			)}

			<div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
				<Card className="bg-background">
					<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
						<CardTitle className="text-sm font-medium">CPU Usage</CardTitle>
					</CardHeader>
					<CardContent>
						<div className="flex flex-col gap-2 w-full">
							<span className="text-sm text-muted-foreground">
								Used: {String(currentData.cpu.value ?? "0%")}
							</span>
							<Progress
								value={Number.parseInt(
									String(currentData.cpu.value ?? "0%").replace("%", ""),
									10,
								)}
								className="w-full"
							/>
							<DockerCpuChart accumulativeData={accumulativeData.cpu} />
						</div>
					</CardContent>
				</Card>
				<Card className="bg-background">
					<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
						<CardTitle className="text-sm font-medium">Memory Usage</CardTitle>
					</CardHeader>
					<CardContent>
						<div className="flex flex-col gap-2 w-full">
							<span className="text-sm text-muted-foreground">
								{`Used:  ${memoryValue.used} / Limit: ${memoryValue.total} `}
							</span>
							<Progress
								value={getMemoryUsagePercentage(
									memoryValue.used,
									memoryValue.total,
								)}
								className="w-full"
							/>
							{showSwapUsage && swapValue && (
								<div className="mt-1 flex flex-col gap-2">
									<span className="text-sm text-muted-foreground">
										{`Swap:  ${swapValue.used} / Limit: ${swapValue.total} `}
									</span>
									<Progress
										value={getMemoryUsagePercentage(
											swapValue.used,
											swapValue.total,
										)}
										className="w-[100%]"
									/>
								</div>
							)}
							<DockerMemoryChart
								accumulativeData={accumulativeData.memory}
								memoryLimitGB={
									convertMemoryToBytes(memoryValue.total) / 1024 ** 3
								}
							/>
						</div>
					</CardContent>
				</Card>
				{appName === "dokploy" && (
					<Card className="bg-background">
						<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
							<CardTitle className="text-sm font-medium">Disk Space</CardTitle>
						</CardHeader>
						<CardContent>
							<div className="flex flex-col gap-2 w-full">
								<span className="text-sm text-muted-foreground">
									{`Used:  ${currentData.disk.value.diskUsage} GB / Limit: ${currentData.disk.value.diskTotal} GB`}
								</span>
								<Progress
									value={currentData.disk.value.diskUsedPercentage}
									className="w-full"
								/>
								<DockerDiskChart
									accumulativeData={accumulativeData.disk}
									diskTotal={currentData.disk.value.diskTotal}
								/>
							</div>
						</CardContent>
					</Card>
				)}
				{appName === "dokploy" && (
					<Card className="bg-background">
						<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
							<CardTitle className="text-sm font-medium">
								Docker Disk Usage
							</CardTitle>
						</CardHeader>
						<CardContent>
							<DockerDiskUsageChart serverId={serverId} />
						</CardContent>
					</Card>
				)}

				<Card className="bg-background">
					<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
						<CardTitle className="text-sm font-medium">Block I/O</CardTitle>
					</CardHeader>
					<CardContent>
						<div className="flex flex-col gap-2 w-full">
							<span className="text-sm text-muted-foreground">
								{`Read: ${formatMb(currentData.block.value.readMb)} / Write: ${formatMb(currentData.block.value.writeMb)}`}
							</span>
							<DockerBlockChart accumulativeData={accumulativeData.block} />
						</div>
					</CardContent>
				</Card>
				<Card className="bg-background">
					<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
						<CardTitle className="text-sm font-medium">Network I/O</CardTitle>
					</CardHeader>
					<CardContent>
						<div className="flex flex-col gap-2 w-full">
							<span className="text-sm text-muted-foreground">
								{`In: ${formatMb(currentData.network.value.inputMb)} / Out: ${formatMb(currentData.network.value.outputMb)}`}
							</span>
							<DockerNetworkChart accumulativeData={accumulativeData.network} />
						</div>
					</CardContent>
				</Card>
			</div>
		</div>
	);
};
