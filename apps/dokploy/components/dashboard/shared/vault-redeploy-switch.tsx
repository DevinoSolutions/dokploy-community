import { formatDistanceToNow } from "date-fns";
import { toast } from "sonner";
import { Switch } from "@/components/ui/switch";
import { api } from "@/utils/api";

type Props =
	| { serviceType: "application"; serviceId: string; className?: string }
	| { serviceType: "compose"; serviceId: string; className?: string };

const ago = (value: Date | string | null | undefined) =>
	value ? formatDistanceToNow(new Date(value), { addSuffix: true }) : null;

const OUTCOME_TEXT: Record<string, string> = {
	baseline: "values recorded as running",
	unchanged: "no change",
	"refs-changed":
		"the env names other vault references than the running deployment: deploy to apply it",
	"already-queued":
		"changed; a redeploy was already queued for these values (see Deployments)",
	queued: "changed; redeploy queued",
	busy: "skipped, a deploy was in progress",
	"not-deployed": "skipped, the service is not deployed",
	"no-references": "no ${{vault.*}} references",
	error: "failed",
};

/**
 * "Redeploy when a vault secret changes" (docs/vault-redeploy-on-change.md):
 * the switch and the status of the last check. Shows times and "changed" only,
 * never a value.
 */
export const VaultRedeploySwitch = ({
	serviceType,
	serviceId,
	className,
}: Props) => {
	const utils = api.useUtils();
	const isApplication = serviceType === "application";
	const applicationStatus = api.application.vaultRedeployStatus.useQuery(
		{ applicationId: serviceId },
		{ enabled: isApplication && !!serviceId, refetchInterval: 30_000 },
	);
	const composeStatus = api.compose.vaultRedeployStatus.useQuery(
		{ composeId: serviceId },
		{ enabled: !isApplication && !!serviceId, refetchInterval: 30_000 },
	);
	const status = isApplication ? applicationStatus.data : composeStatus.data;
	const { mutateAsync: updateApplication } =
		api.application.update.useMutation();
	const { mutateAsync: updateCompose } = api.compose.update.useMutation();

	const onToggle = async (enabled: boolean) => {
		try {
			if (isApplication) {
				await updateApplication({
					applicationId: serviceId,
					vaultRedeployOnChange: enabled,
				});
				await Promise.all([
					utils.application.one.invalidate({ applicationId: serviceId }),
					utils.application.vaultRedeployStatus.invalidate({
						applicationId: serviceId,
					}),
				]);
			} else {
				await updateCompose({
					composeId: serviceId,
					vaultRedeployOnChange: enabled,
				});
				await Promise.all([
					utils.compose.one.invalidate({ composeId: serviceId }),
					utils.compose.vaultRedeployStatus.invalidate({
						composeId: serviceId,
					}),
				]);
			}
			toast.success("Redeploy on vault change updated");
		} catch {
			toast.error("Error updating Redeploy on vault change");
		}
	};

	const lastCheck = ago(status?.lastCheckAt);
	const outcome = status?.lastCheckOutcome
		? (OUTCOME_TEXT[status.lastCheckOutcome] ?? status.lastCheckOutcome)
		: null;

	return (
		<div
			className={`flex flex-col gap-1 rounded-md px-4 py-2 border ${className ?? ""}`}
		>
			<div className="flex flex-row items-center gap-2 justify-between">
				<span className="text-sm font-medium">Redeploy on vault change</span>
				<Switch
					aria-label="Toggle redeploy when a vault secret changes"
					checked={status?.enabled ?? false}
					disabled={!status}
					onCheckedChange={onToggle}
					className="flex flex-row gap-2 items-center data-[state=checked]:bg-primary"
				/>
			</div>
			{status?.enabled && (
				<p className="text-xs text-muted-foreground">
					{!status.hasVaultReferences
						? "This service uses no ${{vault.*}} references."
						: lastCheck
							? `Last check ${lastCheck}: ${outcome}.`
							: "Waiting for the first check."}
				</p>
			)}
			{status?.enabled && status.lastCheckError && (
				<p className="text-xs text-destructive break-words">
					Could not read the vault {ago(status.lastCheckErrorAt)}; the running
					service was left alone: {status.lastCheckError}
				</p>
			)}
		</div>
	);
};
