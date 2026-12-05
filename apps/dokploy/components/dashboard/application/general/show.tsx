import { githubActionsPushTarget } from "@dokploy/server/services/build-origin-shared";
import { isGhaSourceType } from "@dokploy/server/services/gha-connect/provider";
import {
	Ban,
	CheckCircle2,
	Hammer,
	RefreshCcw,
	Rocket,
	Terminal,
} from "lucide-react";
import { useRouter } from "next/router";
import { Tooltip as TooltipPrimitive } from "radix-ui";
import { toast } from "sonner";
import { ShowBuildChooseForm } from "@/components/dashboard/application/build/show";
import { ShowProviderForm } from "@/components/dashboard/application/general/generic/show";
import { DialogAction } from "@/components/shared/dialog-action";
import {
	GithubActionsAdvanced,
	GithubActionsRedeployHint,
} from "@/components/shared/github-actions-panel";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Switch } from "@/components/ui/switch";
import {
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
} from "@/components/ui/tooltip";
import { api } from "@/utils/api";
import { DockerTerminalModal } from "../../settings/web-server/docker-terminal-modal";
import { redeployCopy } from "../../shared/gha-provider-model";
import { VaultRedeploySwitch } from "../../shared/vault-redeploy-switch";

interface Props {
	applicationId: string;
}

export const ShowGeneralApplication = ({ applicationId }: Props) => {
	const router = useRouter();
	const { data: permissions } = api.user.getPermissions.useQuery();
	const canDeploy = permissions?.deployment.create ?? false;
	const canUpdateService = permissions?.service.create ?? false;
	const { data, refetch } = api.application.one.useQuery(
		{
			applicationId,
		},
		{ enabled: !!applicationId },
	);
	const { mutateAsync: update } = api.application.update.useMutation();
	const { mutateAsync: start, isPending: isStarting } =
		api.application.start.useMutation();
	const { mutateAsync: stop, isPending: isStopping } =
		api.application.stop.useMutation();

	const { mutateAsync: deploy } = api.application.deploy.useMutation();

	const { mutateAsync: reload, isPending: isReloading } =
		api.application.reload.useMutation();

	const { mutateAsync: redeploy } = api.application.redeploy.useMutation();

	// Built in GitHub Actions: Dokploy only pulls and starts the image (T-12424).
	// A service whose provider is GitHub Actions (T-13879) counts too, before its first release is built.
	const isGhaProvider = isGhaSourceType(data?.sourceType);
	const isGithubActions =
		data?.buildOrigin === "github-actions" || isGhaProvider;
	const { data: ghaConnection } = api.ghaConnection.one.useQuery(
		{ serviceType: "application", serviceId: applicationId },
		{ enabled: isGhaProvider && !!applicationId, retry: false },
	);
	const redeployLabels = redeployCopy(ghaConnection?.trackedBranch);

	const rebuildAction = canDeploy && (
		<DialogAction
			title="Rebuild Application"
			description="Are you sure you want to rebuild this application?"
			type="default"
			onClick={async () => {
				await redeploy({
					applicationId: applicationId,
				})
					.then(() => {
						toast.success("Application rebuilt successfully");
						refetch();
					})
					.catch(() => {
						toast.error("Error rebuilding application");
					});
			}}
		>
			<Button
				variant="secondary"
				isLoading={data?.applicationStatus === "running"}
				className="flex items-center gap-1.5 group focus-visible:ring-2 focus-visible:ring-offset-2"
			>
				<Tooltip>
					<TooltipTrigger asChild>
						<div className="flex items-center">
							<Hammer className="size-4 mr-1" />
							Rebuild
						</div>
					</TooltipTrigger>
					<TooltipPrimitive.Portal>
						<TooltipContent sideOffset={5} className="z-60">
							<p>Only rebuilds the application without downloading new code</p>
						</TooltipContent>
					</TooltipPrimitive.Portal>
				</Tooltip>
			</Button>
		</DialogAction>
	);

	return (
		<>
			<Card className="bg-background">
				<CardHeader>
					<CardTitle className="text-xl">Deploy Settings</CardTitle>
				</CardHeader>
				<CardContent className="grid grid-cols-2 lg:flex lg:flex-row lg:flex-wrap gap-4">
					<TooltipProvider delayDuration={0} disableHoverableContent={false}>
						{canDeploy && (
							<div
								className={
									isGithubActions
										? "col-span-2 flex flex-col items-start gap-2 lg:basis-full"
										: "contents"
								}
							>
								<DialogAction
									title={
										isGithubActions
											? redeployLabels.label
											: "Deploy Application"
									}
									description={
										isGithubActions
											? redeployLabels.confirm
											: "Are you sure you want to deploy this application?"
									}
									type="default"
									onClick={async () => {
										await deploy({
											applicationId: applicationId,
										})
											.then(() => {
												toast.success(
													isGithubActions
														? "Redeploying the current version"
														: "Application deployed successfully",
												);
												refetch();
												router.push(
													`/dashboard/project/${data?.environment.projectId}/environment/${data?.environmentId}/services/application/${applicationId}?tab=deployments`,
												);
											})
											.catch(() => {
												toast.error("Error deploying application");
											});
									}}
								>
									<Button
										variant="default"
										isLoading={data?.applicationStatus === "running"}
										className="flex items-center gap-1.5 group focus-visible:ring-2 focus-visible:ring-offset-2"
									>
										<Tooltip>
											<TooltipTrigger asChild>
												<div className="flex items-center">
													<Rocket className="size-4 mr-1" />
													{isGithubActions ? redeployLabels.label : "Deploy"}
												</div>
											</TooltipTrigger>
											<TooltipPrimitive.Portal>
												<TooltipContent sideOffset={5} className="z-60">
													<p>
														{isGithubActions
															? "Pulls the current image again and restarts the application"
															: "Downloads the source code and performs a complete build"}
													</p>
												</TooltipContent>
											</TooltipPrimitive.Portal>
										</Tooltip>
									</Button>
								</DialogAction>
								{isGithubActions && (
									<GithubActionsRedeployHint
										target={
											ghaConnection?.trackedBranch ??
											githubActionsPushTarget({
												branch: data?.branch,
												sourceType: data?.sourceType,
												buildRepository: data?.buildRepository,
											})
										}
									/>
								)}
							</div>
						)}
						{canDeploy && (
							<DialogAction
								title="Reload Application"
								description="Are you sure you want to reload this application?"
								type="default"
								onClick={async () => {
									await reload({
										applicationId: applicationId,
										appName: data?.appName || "",
									})
										.then(() => {
											toast.success("Application reloaded successfully");
											refetch();
										})
										.catch(() => {
											toast.error("Error reloading application");
										});
								}}
							>
								<Button
									variant="secondary"
									isLoading={isReloading}
									className="flex items-center gap-1.5 group focus-visible:ring-2 focus-visible:ring-offset-2"
								>
									<Tooltip>
										<TooltipTrigger asChild>
											<div className="flex items-center">
												<RefreshCcw className="size-4 mr-1" />
												Reload
											</div>
										</TooltipTrigger>
										<TooltipPrimitive.Portal>
											<TooltipContent sideOffset={5} className="z-60">
												<p>Reload the application without rebuilding it</p>
											</TooltipContent>
										</TooltipPrimitive.Portal>
									</Tooltip>
								</Button>
							</DialogAction>
						)}
						{!isGithubActions && rebuildAction}

						{canDeploy && data?.applicationStatus === "idle" ? (
							<DialogAction
								title="Start Application"
								description="Are you sure you want to start this application?"
								type="default"
								onClick={async () => {
									await start({
										applicationId: applicationId,
									})
										.then(() => {
											toast.success("Application started successfully");
											refetch();
										})
										.catch(() => {
											toast.error("Error starting application");
										});
								}}
							>
								<Button
									variant="secondary"
									isLoading={isStarting}
									className="flex items-center gap-1.5 group focus-visible:ring-2 focus-visible:ring-offset-2"
								>
									<Tooltip>
										<TooltipTrigger asChild>
											<div className="flex items-center">
												<CheckCircle2 className="size-4 mr-1" />
												Start
											</div>
										</TooltipTrigger>
										<TooltipPrimitive.Portal>
											<TooltipContent sideOffset={5} className="z-60">
												<p>
													Start the application (requires a previous successful
													build)
												</p>
											</TooltipContent>
										</TooltipPrimitive.Portal>
									</Tooltip>
								</Button>
							</DialogAction>
						) : canDeploy ? (
							<DialogAction
								title="Stop Application"
								description="Are you sure you want to stop this application?"
								onClick={async () => {
									await stop({
										applicationId: applicationId,
									})
										.then(() => {
											toast.success("Application stopped successfully");
											refetch();
										})
										.catch(() => {
											toast.error("Error stopping application");
										});
								}}
							>
								<Button
									variant="destructive"
									isLoading={isStopping}
									className="flex items-center gap-1.5 group focus-visible:ring-2 focus-visible:ring-offset-2"
								>
									<Tooltip>
										<TooltipTrigger asChild>
											<div className="flex items-center">
												<Ban className="size-4 mr-1" />
												Stop
											</div>
										</TooltipTrigger>
										<TooltipPrimitive.Portal>
											<TooltipContent sideOffset={5} className="z-60">
												<p>Stop the currently running application</p>
											</TooltipContent>
										</TooltipPrimitive.Portal>
									</Tooltip>
								</Button>
							</DialogAction>
						) : null}
					</TooltipProvider>
					<DockerTerminalModal
						appName={data?.appName || ""}
						serverId={data?.serverId || ""}
						serviceId={applicationId}
					>
						<Button
							variant="outline"
							className="flex items-center gap-1.5 focus-visible:ring-2 focus-visible:ring-offset-2 col-span-2"
						>
							<Terminal className="size-4 mr-1" />
							Open Terminal
						</Button>
					</DockerTerminalModal>
					{/* GitHub Actions starts every deploy and Dokploy builds and caches nothing here (T-12502). */}
					{canUpdateService && !isGithubActions && (
						<div className="flex flex-row items-center gap-2 justify-between rounded-md px-4 py-2 border col-span-2 md:col-span-1">
							<span className="text-sm font-medium">Autodeploy</span>
							<Switch
								aria-label="Toggle autodeploy"
								checked={data?.autoDeploy || false}
								onCheckedChange={async (enabled) => {
									await update({
										applicationId,
										autoDeploy: enabled,
									})
										.then(async () => {
											toast.success("Auto Deploy Updated");
											await refetch();
										})
										.catch(() => {
											toast.error("Error updating Auto Deploy");
										});
								}}
								className="flex flex-row gap-2 items-center data-[state=checked]:bg-primary"
							/>
						</div>
					)}

					{canUpdateService && !isGithubActions && (
						<div className="flex flex-row items-center gap-2 justify-between rounded-md px-4 py-2 border col-span-2 md:col-span-1">
							<span className="text-sm font-medium">Clean Cache</span>
							<Switch
								aria-label="Toggle clean cache"
								checked={data?.cleanCache || false}
								onCheckedChange={async (enabled) => {
									await update({
										applicationId,
										cleanCache: enabled,
									})
										.then(async () => {
											toast.success("Clean Cache Updated");
											await refetch();
										})
										.catch(() => {
											toast.error("Error updating Clean Cache");
										});
								}}
								className="flex flex-row gap-2 items-center data-[state=checked]:bg-primary"
							/>
						</div>
					)}

					{canUpdateService && (
						<VaultRedeploySwitch
							serviceType="application"
							serviceId={applicationId}
							className="col-span-2 md:col-span-1"
						/>
					)}
				</CardContent>
			</Card>
			{isGhaProvider ? (
				<ShowProviderForm applicationId={applicationId} />
			) : isGithubActions ? (
				<GithubActionsAdvanced description="The image and where it comes from. Build, cache and autodeploy settings are hidden because GitHub Actions builds this service.">
					<ShowProviderForm applicationId={applicationId} />
				</GithubActionsAdvanced>
			) : (
				<>
					<ShowProviderForm applicationId={applicationId} />
					<ShowBuildChooseForm applicationId={applicationId} />
				</>
			)}
		</>
	);
};
