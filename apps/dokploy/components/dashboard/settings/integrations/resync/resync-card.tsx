import { describeCredentialExpiry } from "@dokploy/server/utils/vault/credential-expiry";
import { Loader2 } from "lucide-react";
import Link from "next/link";
import { ResyncIcon } from "@/components/icons/vault-provider-icons";
import { LearnMoreLink } from "@/components/shared/learn-more-link";
import { Badge } from "@/components/ui/badge";
import { INTEGRATION_LEARN_MORE_URLS } from "../integration-links";

const RESYNC_SITE_URL = "https://resyncsecrets.com";
export const SECRETS_SETTINGS_PATH = "/dashboard/settings/secrets";

export type ResyncConnection = {
	vaultProviderId: string;
	name: string;
	credentialExpiresAt: string | null;
	projects: number;
};

type Props = {
	/** undefined while loading or when the list could not be read. */
	connections: ResyncConnection[] | undefined;
	isPending: boolean;
};

const expiryBadgeVariant = {
	ok: "secondary",
	warning: "yellow",
	expired: "red",
} as const;

const Connection = ({ connection }: { connection: ResyncConnection }) => {
	const expiry = describeCredentialExpiry(connection.credentialExpiresAt);
	return (
		<li className="flex flex-row flex-wrap items-center gap-2">
			<span className="font-medium break-all">{connection.name}</span>
			<Badge variant={connection.projects === 0 ? "destructive" : "secondary"}>
				{connection.projects === 0
					? "Not assigned"
					: `${connection.projects} ${connection.projects === 1 ? "project" : "projects"}`}
			</Badge>
			{expiry && (
				<Badge variant={expiryBadgeVariant[expiry.level]}>{expiry.label}</Badge>
			)}
		</li>
	);
};

/**
 * What the Resync card shows. A Resync connection is a secrets provider, one
 * per environment, so it is added and edited under Settings → Secrets; this
 * card lists the connections and leads there.
 */
export const ResyncCard = ({ connections, isPending }: Props) => (
	<div className="flex flex-col gap-3 rounded-lg border bg-background p-4">
		<div className="flex flex-row gap-3">
			<ResyncIcon className="size-10 shrink-0" />
			<div className="flex flex-col gap-1">
				<span className="text-base font-medium">Resync</span>
				<span className="text-sm text-muted-foreground">
					Keep the secrets of your services in Resync. Environment variables
					hold only references, and Dokploy reads the values at deploy.
				</span>
			</div>
		</div>

		{isPending ? (
			<div className="flex flex-row items-center gap-2 text-sm text-muted-foreground">
				<Loader2 className="size-4 animate-spin" />
				<span>Loading...</span>
			</div>
		) : (
			<div className="flex flex-col items-start gap-3 rounded-lg bg-sidebar p-3 text-sm">
				{!connections ? (
					<span className="text-muted-foreground">
						The connections could not be loaded. Reload the page to try again.
					</span>
				) : connections.length === 0 ? (
					<span className="text-muted-foreground">
						Not connected. Add Resync as a secrets provider, with the server
						token Resync gives you for an environment.
					</span>
				) : (
					<ul className="flex flex-col gap-2">
						{connections.map((connection) => (
							<Connection
								key={connection.vaultProviderId}
								connection={connection}
							/>
						))}
					</ul>
				)}
				<Link href={SECRETS_SETTINGS_PATH} className="font-medium underline">
					{connections?.length ? "Manage in Secrets" : "Open Secrets"}
				</Link>
			</div>
		)}

		<div className="flex flex-row items-center justify-between gap-2">
			<LearnMoreLink href={INTEGRATION_LEARN_MORE_URLS.resync} />
			<div className="flex items-center justify-end gap-1 text-xs text-muted-foreground">
				<span>Secrets by</span>
				<a
					href={RESYNC_SITE_URL}
					target="_blank"
					rel="noopener noreferrer"
					className="font-medium text-foreground hover:underline"
				>
					Resync
				</a>
			</div>
		</div>
	</div>
);
